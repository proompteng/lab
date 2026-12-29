from __future__ import annotations

import dataclasses
import hashlib
import json
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pytest

from bayn_research.harness import catalog as harness_catalog
from bayn_research.intraday import one_slot_replay
from bayn_research.intraday.one_slot_replay import CompactPanel, SessionView, SignalProposal
from bayn_research.intraday.residual_reversion import (
    DEFAULT_CONFIG,
    META_ISSUER_CUTOVER,
    RULES_HASH,
    V1_CONFIG,
    V1_RULES_HASH,
    ClimaxReversionConfig,
    ShockReversionConfig,
    build_causal_baselines,
    evaluate_shock_view,
    evaluate_view,
    main,
    make_residual_reversion_signal,
    rules_hash,
)


def _weekdays(start: str, count: int) -> tuple[str, ...]:
    current = date.fromisoformat(start)
    out: list[str] = []
    while len(out) < count:
        if current.weekday() < 5:
            out.append(current.isoformat())
        current += timedelta(days=1)
    return tuple(out)


def _make_panel(
    symbols: tuple[str, ...] = ("NVDA", "SMH", "AMD", "AVGO", "MU"),
    *,
    start_date: str = "2022-06-10",
    num_days: int = 13,
    n_bars: int = 78,
    bar_minutes: int = 5,
    max_bars_override: dict[int, int] | None = None,
    price: float = 100.0,
    volume: float = 10_000.0,
) -> CompactPanel:
    dates = _weekdays(start_date, num_days)
    t, n = len(dates), len(symbols)
    max_bars = np.full(t, n_bars, dtype=np.int64)
    if max_bars_override is not None:
        for d, mb in max_bars_override.items():
            max_bars[d] = mb
    open_px = np.full((t, n), price, dtype=np.float64)
    ohlcvw = np.empty((t, n, n_bars, 5), dtype=np.float64)
    ohlcvw[..., 0] = price
    ohlcvw[..., 1] = price + 0.10
    ohlcvw[..., 2] = price - 0.10
    ohlcvw[..., 3] = price
    ohlcvw[..., 4] = price
    vol = np.full((t, n, n_bars), volume, dtype=np.float64)
    eligible = np.ones((t, n), dtype=np.bool_)
    for j, sym in enumerate(symbols):
        if sym == "META":
            for d, day in enumerate(dates):
                if day < META_ISSUER_CUTOVER:
                    eligible[d, j] = False
                    ohlcvw[d, j] = np.nan
                    vol[d, j] = np.nan
    for d in range(t):
        if max_bars[d] < n_bars:
            ohlcvw[d, :, max_bars[d] :] = np.nan
            vol[d, :, max_bars[d] :] = np.nan
    return CompactPanel(
        sha256="0" * 64,
        dates=dates,
        symbols=symbols,
        max_bars=max_bars,
        open_px=open_px,
        ohlcvw=ohlcvw,
        volume=vol,
        eligible_mask=eligible,
        bar_minutes=bar_minutes,
    )


def _inject_shock_long(
    panel: CompactPanel,
    day: int,
    sym_idx: int,
    bar: int,
    *,
    shock_open: float = 100.0,
    shock_close: float = 98.5,
    shock_vol: float = 10_000.0,
    k_bars: int = 1,
) -> None:
    win_start = bar - k_bars + 1
    panel.ohlcvw[day, sym_idx, win_start, 0] = shock_open
    panel.ohlcvw[day, sym_idx, win_start, 1] = max(shock_open, shock_close) + 0.05
    panel.ohlcvw[day, sym_idx, win_start, 2] = min(shock_open, shock_close) - 0.05
    panel.ohlcvw[day, sym_idx, bar, 1] = max(panel.ohlcvw[day, sym_idx, bar, 1], shock_close)
    panel.ohlcvw[day, sym_idx, bar, 2] = min(panel.ohlcvw[day, sym_idx, bar, 2], shock_close)
    panel.ohlcvw[day, sym_idx, bar, 3] = shock_close
    panel.ohlcvw[day, sym_idx, bar, 4] = (shock_open + shock_close) / 2.0
    for idx in range(win_start, bar + 1):
        panel.volume[day, sym_idx, idx] = shock_vol


def _inject_climax_long(
    panel: CompactPanel,
    day: int,
    sym_idx: int,
    confirm_bar: int,
    *,
    climax_vol: float = 25_000.0,
    confirm_vol: float = 15_000.0,
    climax_open: float = 99.10,
    climax_high: float = 99.15,
    climax_low: float = 98.25,
    climax_close: float = 98.60,
    climax_vwap: float = 98.70,
    confirm_open: float = 98.60,
    confirm_high: float = 98.78,
    confirm_low: float = 98.55,
    confirm_close: float = 98.75,
    confirm_vwap: float = 98.68,
) -> None:
    panel.ohlcvw[day, sym_idx, confirm_bar - 2] = [99.80, 99.85, 99.05, 99.10, 99.40]
    panel.ohlcvw[day, sym_idx, confirm_bar - 1] = [climax_open, climax_high, climax_low, climax_close, climax_vwap]
    panel.volume[day, sym_idx, confirm_bar - 1] = climax_vol
    panel.ohlcvw[day, sym_idx, confirm_bar] = [confirm_open, confirm_high, confirm_low, confirm_close, confirm_vwap]
    panel.volume[day, sym_idx, confirm_bar] = confirm_vol


def _slice_view(
    panel: CompactPanel,
    day: int,
    bar: int,
    tradable_indices: tuple[int, ...] | None = None,
) -> SessionView:
    end = bar + 1
    return SessionView(
        day_index=day,
        session_date=panel.dates[day],
        bar_index=bar,
        max_bars=int(panel.max_bars[day]),
        bar_minutes=panel.bar_minutes,
        symbols=panel.symbols,
        eligible_mask=panel.eligible_mask[day],
        tradable_indices=tuple(range(len(panel.symbols))) if tradable_indices is None else tradable_indices,
        open_px=panel.open_px[day],
        open=panel.ohlcvw[day, :, :end, 0],
        high=panel.ohlcvw[day, :, :end, 1],
        low=panel.ohlcvw[day, :, :end, 2],
        close=panel.ohlcvw[day, :, :end, 3],
        vwap=panel.ohlcvw[day, :, :end, 4],
        volume=panel.volume[day, :, :end],
        prior_dates=panel.dates[:day],
        prior_max_bars=panel.max_bars[:day],
        prior_open_px=panel.open_px[:day],
        prior_ohlcvw=panel.ohlcvw[:day],
        prior_volume=panel.volume[:day],
        prior_eligible_mask=panel.eligible_mask[:day],
    )


def test_v2_rules_hash_and_config_validation() -> None:
    assert isinstance(DEFAULT_CONFIG, ShockReversionConfig)
    assert isinstance(V1_CONFIG, ClimaxReversionConfig)
    assert len(RULES_HASH) == 64
    assert len(V1_RULES_HASH) == 64
    assert RULES_HASH != V1_RULES_HASH
    assert rules_hash(DEFAULT_CONFIG) == RULES_HASH
    assert rules_hash(V1_CONFIG) == V1_RULES_HASH

    with pytest.raises(ValueError, match="long-only"):
        ShockReversionConfig(allow_short=True)
    with pytest.raises(ValueError, match="residual dislocation"):
        ShockReversionConfig(min_residual_dislocation_bps=200.0, max_residual_dislocation_bps=150.0)
    with pytest.raises(ValueError, match="stop distance"):
        ShockReversionConfig(min_stop_bps=350.0, max_stop_bps=300.0)
    with pytest.raises(ValueError, match="dollar_volume"):
        ShockReversionConfig(min_dollar_volume_usd=-1.0)
    with pytest.raises(ValueError, match="long-only"):
        ClimaxReversionConfig(allow_short=True)


def test_v2_generates_peer_median_shock_proposal_matching_contract() -> None:
    panel = _make_panel(num_days=1, bar_minutes=5, n_bars=78)
    _inject_shock_long(panel, day=0, sym_idx=0, bar=2, shock_open=100.0, shock_close=98.5, shock_vol=10_000.0)
    signal = make_residual_reversion_signal()
    proposals = signal(_slice_view(panel, day=0, bar=2))

    assert len(proposals) == 1
    p = proposals[0]
    expected_res = abs(float(np.log(98.5 / 100.0)))
    expected_stop_frac = min(0.0300, max(0.0100, 1.5 * expected_res))
    assert isinstance(p, SignalProposal)
    assert p.symbol_index == 0
    assert p.side == 1
    assert p.stop_price == pytest.approx(98.5 * (1.0 - expected_stop_frac))
    assert p.target_price == pytest.approx(98.5 * (1.0 + 3.0 * expected_stop_frac))
    assert p.score == pytest.approx(expected_res * 10_000.0)
    assert p.tie_breaker == pytest.approx(98.5 * 10_000.0)
    assert p.dollar_volume == pytest.approx(98.5 * 10_000.0)
    assert p.max_hold_bars == 9
    assert p.tag == "shock_reversion_long_peer_median"


def test_v2_supports_dynamic_one_minute_bars_and_early_close_cutoff() -> None:
    # 1m panel: horizon k=5, warmup=10, cutoff=60, max_hold=45.
    panel_1m = _make_panel(num_days=1, bar_minutes=1, n_bars=390)
    _inject_shock_long(
        panel_1m, day=0, sym_idx=0, bar=9, shock_open=100.0, shock_close=98.5, shock_vol=2_000.0, k_bars=5
    )
    assert evaluate_shock_view(_slice_view(panel_1m, day=0, bar=9)) == []

    _inject_shock_long(
        panel_1m, day=0, sym_idx=0, bar=10, shock_open=100.0, shock_close=98.5, shock_vol=2_000.0, k_bars=5
    )
    props_1m = evaluate_shock_view(_slice_view(panel_1m, day=0, bar=10))
    assert len(props_1m) == 1
    assert props_1m[0].max_hold_bars == 45

    # Early-close 5m session (max_bars=42): cutoff=12 bars -> entry bar b+1 must be < 30 (b <= 28).
    early_panel = _make_panel(num_days=1, bar_minutes=5, n_bars=78, max_bars_override={0: 42})
    _inject_shock_long(early_panel, day=0, sym_idx=0, bar=29, shock_open=100.0, shock_close=98.5)
    assert evaluate_shock_view(_slice_view(early_panel, day=0, bar=29)) == []

    _inject_shock_long(early_panel, day=0, sym_idx=0, bar=28, shock_open=100.0, shock_close=98.5)
    assert len(evaluate_shock_view(_slice_view(early_panel, day=0, bar=28))) == 1


@pytest.mark.parametrize(
    ("name", "bar", "kwargs"),
    [
        ("warmup_bar_0", 0, {"shock_open": 100.0, "shock_close": 98.5, "shock_vol": 10_000.0}),
        ("warmup_bar_1", 1, {"shock_open": 100.0, "shock_close": 98.5, "shock_vol": 10_000.0}),
        ("small_residual_80bp", 5, {"shock_open": 100.0, "shock_close": 99.2, "shock_vol": 10_000.0}),
        ("halt_cap_650bp", 5, {"shock_open": 100.0, "shock_close": 93.7, "shock_vol": 10_000.0}),
        ("up_bar_gap_down", 5, {"shock_open": 98.0, "shock_close": 98.5, "shock_vol": 10_000.0}),
        ("low_dollar_volume", 5, {"shock_open": 100.0, "shock_close": 98.5, "shock_vol": 2_000.0}),
    ],
)
def test_v2_rejects_invalid_and_filtered_shocks(name: str, bar: int, kwargs: dict[str, float]) -> None:
    panel = _make_panel(num_days=1, bar_minutes=5, n_bars=78)
    _inject_shock_long(panel, day=0, sym_idx=0, bar=bar, **kwargs)
    assert evaluate_shock_view(_slice_view(panel, day=0, bar=bar)) == [], f"expected rejection for {name}"


def test_v2_rejects_crashing_peers_etfs_and_insufficient_peers() -> None:
    # Broad peer crash (-120 bp) shrinks NVDA residual from -151 bp to -31 bp -> rejected.
    crash_panel = _make_panel(num_days=1, bar_minutes=5, n_bars=78)
    for peer in (1, 2, 3, 4):
        crash_panel.ohlcvw[0, peer, 5, 3] = 98.80
    _inject_shock_long(crash_panel, day=0, sym_idx=0, bar=5, shock_open=100.0, shock_close=98.50)
    assert evaluate_shock_view(_slice_view(crash_panel, day=0, bar=5)) == []

    # Benchmark ETF itself (SMH) is excluded from proposals.
    etf_panel = _make_panel(num_days=1, bar_minutes=5, n_bars=78)
    _inject_shock_long(etf_panel, day=0, sym_idx=1, bar=5, shock_open=100.0, shock_close=98.50)
    assert evaluate_shock_view(_slice_view(etf_panel, day=0, bar=5)) == []

    # Only 2 valid peers (< min_peers=3) plus TLT (non-equity excluded from peer pool).
    few_panel = _make_panel(symbols=("NVDA", "AMD", "AVGO", "TLT"), num_days=1, bar_minutes=5, n_bars=78)
    _inject_shock_long(few_panel, day=0, sym_idx=0, bar=5, shock_open=100.0, shock_close=98.50)
    assert evaluate_shock_view(_slice_view(few_panel, day=0, bar=5)) == []


def test_v2_excludes_meta_before_cutover_from_signals_and_peer_basket() -> None:
    # 3 valid peers (AAPL, MSFT, GOOGL) + META pre-cutover (must not affect peer median or trigger).
    symbols = ("META", "NVDA", "AAPL", "MSFT", "GOOGL")
    panel = _make_panel(symbols=symbols, start_date="2022-06-08", num_days=2, bar_minutes=5, n_bars=78)
    assert panel.dates == ("2022-06-08", "2022-06-09")

    # Forge eligible_mask=True on META pre-cutover with a huge drop; NVDA must still trigger against AAPL/MSFT/GOOGL
    # and META must never trigger.
    pre_view = _slice_view(panel, day=0, bar=5)
    forged_close = pre_view.close.copy()
    forged_open = pre_view.open.copy()
    forged_vol = pre_view.volume.copy()
    forged_elig = np.ones_like(pre_view.eligible_mask, dtype=np.bool_)
    # META plunges -50% (would pull median down if leaked).
    forged_open[0, 5] = 100.0
    forged_close[0, 5] = 50.0
    forged_vol[0, 5] = 50_000.0
    # NVDA drops -150 bp against flat AAPL/MSFT/GOOGL.
    forged_open[1, 5] = 100.0
    forged_close[1, 5] = 98.5
    forged_vol[1, 5] = 10_000.0

    forged = dataclasses.replace(
        pre_view,
        eligible_mask=forged_elig,
        open=forged_open,
        close=forged_close,
        volume=forged_vol,
    )
    props = evaluate_shock_view(forged)
    assert [symbols[p.symbol_index] for p in props] == ["NVDA"]

    # On/after cutover (2022-06-09), META is eligible.
    _inject_shock_long(panel, day=1, sym_idx=0, bar=5, shock_open=100.0, shock_close=98.5)
    post_props = evaluate_shock_view(_slice_view(panel, day=1, bar=5))
    assert [symbols[p.symbol_index] for p in post_props] == ["META"]


def test_v2_deterministic_tie_breaking_and_strict_causality() -> None:
    panel = _make_panel(symbols=("NVDA", "AMD", "SMH", "AVGO", "MU", "MRVL"), num_days=2, bar_minutes=5, n_bars=78)
    _inject_shock_long(panel, day=0, sym_idx=0, bar=5, shock_open=100.0, shock_close=98.5, shock_vol=10_000.0)  # NVDA
    _inject_shock_long(panel, day=0, sym_idx=1, bar=5, shock_open=100.0, shock_close=98.5, shock_vol=10_000.0)  # AMD
    _inject_shock_long(panel, day=0, sym_idx=3, bar=5, shock_open=100.0, shock_close=98.5, shock_vol=20_000.0)  # AVGO
    base_props = evaluate_shock_view(_slice_view(panel, day=0, bar=5))
    assert [panel.symbols[p.symbol_index] for p in base_props] == ["AVGO", "AMD", "NVDA"]

    # Perturb future bars (>5) on day 0 and all of day 1 with NaNs and extreme prices.
    mut_ohlcvw = panel.ohlcvw.copy()
    mut_vol = panel.volume.copy()
    mut_ohlcvw[0, :, 6:] = np.nan
    mut_vol[0, :, 6:] = np.nan
    mut_ohlcvw[1] = 500.0
    mut_vol[1] = 999_999.0
    perturbed = dataclasses.replace(panel, ohlcvw=mut_ohlcvw, volume=mut_vol)
    assert evaluate_shock_view(_slice_view(perturbed, day=0, bar=5)) == base_props


def test_archived_v1_regression_and_issuer_mask() -> None:
    panel = _make_panel(num_days=14, bar_minutes=5, n_bars=78)
    _inject_climax_long(panel, day=12, sym_idx=0, confirm_bar=16)

    precomputed = make_residual_reversion_signal(panel, config=V1_CONFIG)
    panel_free = make_residual_reversion_signal(config=V1_CONFIG)
    view = _slice_view(panel, day=12, bar=16)
    expected = precomputed(view)
    actual = panel_free(view)
    assert len(actual) == 1
    assert actual == expected
    assert actual[0].tag == "climax_absorption_long_sector"

    # META pre-cutover cannot leak into v1 trailing baselines.
    meta_panel = _make_panel(
        symbols=("META", "AAPL", "MSFT", "GOOGL", "AMZN"),
        start_date="2022-05-24",
        num_days=15,
    )
    cutover_idx = next(i for i, d in enumerate(meta_panel.dates) if d >= META_ISSUER_CUTOVER)
    baselines = build_causal_baselines(meta_panel, config=V1_CONFIG)
    assert np.isnan(baselines.sigma_idio[cutover_idx, 0])
    assert np.isfinite(baselines.sigma_idio[cutover_idx, 1])

    forged = _slice_view(meta_panel, day=cutover_idx - 1, bar=16)
    forged_mask = forged.eligible_mask.copy()
    forged_mask[0] = True
    assert evaluate_view(dataclasses.replace(forged, eligible_mask=forged_mask), baselines, config=V1_CONFIG) == []


def test_cli_uses_verified_shared_replay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    panel_file = tmp_path / "renamed-dev.npz"

    def write_panel(max_bars: list[int]) -> str:
        np.savez(
            panel_file,
            dates=np.array(["2022-06-08", "2022-06-09"]),
            symbols=np.array(["META", "NVDA"]),
            max_bars=np.array(max_bars, dtype=np.int16),
            open_px=np.array([[100, 150], [100, 150]], dtype=np.float32),
            rel_ohlcvw=np.zeros((2, 2, 78, 5), dtype=np.float16),
            log1p_vol=np.full((2, 2, 78), np.log1p(1000), dtype=np.float16),
        )
        return hashlib.sha256(panel_file.read_bytes()).hexdigest()

    def register(digest: str, end: str) -> None:
        entry = harness_catalog.Entry("s3://agents-artifacts/dev.npz", digest, "core-5m", "2022-06-08", end)
        monkeypatch.setitem(one_slot_replay._CATALOG_BY_SHA256, digest, ("dev-panel", entry))

    with pytest.raises(SystemExit):
        main([str(panel_file)])
    with pytest.raises(PermissionError, match="not registered"):
        main([str(panel_file), "--sha256", "0" * 64])
    digest = write_panel([78, 78])
    register(digest, "2025-12-31")
    with pytest.raises(PermissionError, match="sealed or mixed"):
        main([str(panel_file), "--sha256", digest])
    register(digest, "2022-06-09")
    decoded = one_slot_replay.load_compact_panel(panel_file, digest)
    assert decoded.eligible_mask.tolist() == [[False, True], [True, True]]
    assert np.isnan(decoded.ohlcvw[0, 0]).all()
    assert decoded.ohlcvw[0, 1, 0, 3] == pytest.approx(150.0)
    with pytest.raises(ValueError, match="bar_minutes"):
        one_slot_replay.load_compact_panel(panel_file, digest, bar_minutes=0)
    for version in ("v1", "v2"):
        main([str(panel_file), "--sha256", digest, "--candidate", version, "--verify-causality"])
        report = json.loads(capsys.readouterr().out)
        assert report["catalog_entry"] == "dev-panel"
        assert report["dataset_sha256"] == digest
        assert report["bar_minutes"] == 5
        assert report["causality_check"]["passed"] is True
    malformed = write_panel([42, 78])
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        main([str(panel_file), "--sha256", digest])
    register(malformed, "2022-06-09")
    with pytest.raises(ValueError, match="max_bars"):
        main([str(panel_file), "--sha256", malformed])


def test_v1_lower_wick_measured_from_body_bottom_rejects_bullish_zero_wick() -> None:
    # Bullish climax candle with open == low (zero lower wick): old (close - low) / range gave 38.9% >= 35%.
    panel_zero_wick = _make_panel(num_days=14, bar_minutes=5, n_bars=78)
    _inject_climax_long(
        panel_zero_wick,
        day=12,
        sym_idx=0,
        confirm_bar=16,
        climax_open=98.25,
        climax_high=99.15,
        climax_low=98.25,
        climax_close=98.60,
    )
    assert make_residual_reversion_signal(panel_zero_wick, config=V1_CONFIG)(_slice_view(panel_zero_wick, 12, 16)) == []

    # Bearish hammer (min(99.10, 98.60) - 98.25) / 0.90 = 38.9% still passes.
    panel_bear = _make_panel(num_days=14, bar_minutes=5, n_bars=78)
    _inject_climax_long(panel_bear, day=12, sym_idx=0, confirm_bar=16)
    assert len(make_residual_reversion_signal(panel_bear, config=V1_CONFIG)(_slice_view(panel_bear, 12, 16))) == 1

    # Bullish hammer with real lower wick (min(98.58, 98.60) - 98.25) / 0.90 = 36.7% >= 35% still passes.
    panel_bull_hammer = _make_panel(num_days=14, bar_minutes=5, n_bars=78)
    _inject_climax_long(
        panel_bull_hammer,
        day=12,
        sym_idx=0,
        confirm_bar=16,
        climax_open=98.58,
        climax_high=99.15,
        climax_low=98.25,
        climax_close=98.60,
    )
    assert (
        len(make_residual_reversion_signal(panel_bull_hammer, config=V1_CONFIG)(_slice_view(panel_bull_hammer, 12, 16)))
        == 1
    )


def test_v1_prior_slice_cache_invalidates_on_metadata_changes() -> None:
    panel = _make_panel(num_days=14, bar_minutes=5, n_bars=78)
    _inject_climax_long(panel, day=12, sym_idx=0, confirm_bar=16)
    view = _slice_view(panel, day=12, bar=16)
    signal = make_residual_reversion_signal(config=V1_CONFIG)

    assert len(signal(view)) == 1

    # Changing only prior_eligible_mask while sharing price/volume buffers must invalidate cache.
    masked_view = dataclasses.replace(view, prior_eligible_mask=np.zeros_like(view.prior_eligible_mask, dtype=np.bool_))
    assert signal(masked_view) == []

    # Re-evaluating original view restores the valid proposal.
    assert len(signal(view)) == 1

    # Changing only prior_max_bars while sharing price/volume buffers must invalidate cache.
    short_bars_view = dataclasses.replace(view, prior_max_bars=np.ones_like(view.prior_max_bars))
    assert signal(short_bars_view) == []

    # Missing prior metadata fails closed.
    with pytest.raises(ValueError, match="prior_"):
        signal(dataclasses.replace(view, prior_max_bars=None))
    with pytest.raises(ValueError, match="prior_"):
        signal(dataclasses.replace(view, prior_eligible_mask=None))


def test_climax_tie_keeps_remaining_residual_ahead_of_confirmation_turnover_in_replay() -> None:
    from bayn_research.intraday.one_slot_replay import run_one_slot_replay

    panel = _make_panel(symbols=("AAPL", "MSFT", "GOOGL", "META", "AMZN", "NFLX", "QQQ"), num_days=14)
    for index, close, volume in [(0, 98.75, 15_000), (1, 98.73, 12_000)]:
        _inject_climax_long(panel, day=12, sym_idx=index, confirm_bar=16, confirm_vol=volume, confirm_close=close)
        panel.ohlcvw[12, index, 17] = [98.75, 98.80, 98.68, 98.78, 98.75]
    signal = make_residual_reversion_signal(config=V1_CONFIG)
    first, second = signal(_slice_view(panel, 12, 16))
    assert first.score == second.score and first.dollar_volume < second.dollar_volume
    assert panel.symbols[first.symbol_index] == "MSFT"
    report = run_one_slot_replay(
        panel, signal, strategy_name=V1_CONFIG.schema_version, rules_hash=V1_RULES_HASH, include_trades=True
    )
    assert [(tr["symbol"], tr["entry_bar"]) for day in report["sessions"] for tr in day["trades"]] == [("MSFT", 17)]
