from __future__ import annotations

import dataclasses
from datetime import date, timedelta

import numpy as np
import pytest

from bayn_research.intraday.residual_reversion import (
    DEFAULT_CONFIG,
    META_ISSUER_CUTOVER,
    RULES_HASH,
    ClimaxReversionConfig,
    DecodedPanel,
    SignalProposal,
    build_causal_baselines,
    decode_compact_panel,
    evaluate_view,
    make_residual_reversion_signal,
    rules_hash,
)


@dataclasses.dataclass(frozen=True)
class FakeSessionView:
    day_index: int
    session_date: str
    bar_index: int
    max_bars: int
    bar_minutes: int
    symbols: tuple[str, ...]
    eligible_mask: np.ndarray
    tradable_indices: tuple[int, ...]
    open_px: np.ndarray
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    vwap: np.ndarray
    volume: np.ndarray
    prior_dates: tuple[str, ...] = ()
    prior_max_bars: np.ndarray | None = None
    prior_open_px: np.ndarray | None = None
    prior_ohlcvw: np.ndarray | None = None
    prior_volume: np.ndarray | None = None
    prior_eligible_mask: np.ndarray | None = None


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
) -> DecodedPanel:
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
    return DecodedPanel(
        dates=dates,
        symbols=symbols,
        max_bars=max_bars,
        open_px=open_px,
        ohlcvw=ohlcvw,
        volume=vol,
        eligible_mask=eligible,
        bar_minutes=bar_minutes,
    )


def _inject_climax_long(
    panel: DecodedPanel,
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
    # Mild prior drift bar b - 2 so bar b - 1 forms a clean capitulation hammer wick >= 35%.
    panel.ohlcvw[day, sym_idx, confirm_bar - 2] = [99.80, 99.85, 99.05, 99.10, 99.40]
    panel.ohlcvw[day, sym_idx, confirm_bar - 1] = [climax_open, climax_high, climax_low, climax_close, climax_vwap]
    panel.volume[day, sym_idx, confirm_bar - 1] = climax_vol
    panel.ohlcvw[day, sym_idx, confirm_bar] = [confirm_open, confirm_high, confirm_low, confirm_close, confirm_vwap]
    panel.volume[day, sym_idx, confirm_bar] = confirm_vol


def _slice_view(
    panel: DecodedPanel,
    day: int,
    bar: int,
    tradable_indices: tuple[int, ...] | None = None,
) -> FakeSessionView:
    end = bar + 1
    return FakeSessionView(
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


def test_rules_hash_is_deterministic_and_config_validates() -> None:
    assert len(RULES_HASH) == 64
    assert rules_hash(DEFAULT_CONFIG) == RULES_HASH
    with pytest.raises(ValueError, match="long-only"):
        ClimaxReversionConfig(allow_short=True)
    with pytest.raises(ValueError, match="wick"):
        ClimaxReversionConfig(min_wick_absorption=0.0)


def test_generates_climax_long_sector_and_universe_proposals_matching_contract() -> None:
    # Sector basket (SEMIS): NVDA against 4 peers (SMH, AMD, AVGO, MU).
    panel = _make_panel(bar_minutes=5, n_bars=78)
    _inject_climax_long(panel, day=12, sym_idx=0, confirm_bar=16)
    signal = make_residual_reversion_signal(panel)
    proposals = signal(_slice_view(panel, day=12, bar=16))

    assert len(proposals) == 1
    p = proposals[0]
    assert isinstance(p, SignalProposal)
    assert p.symbol_index == 0
    assert p.side == 1
    assert p.stop_price < 98.75 < p.target_price
    assert p.score > DEFAULT_CONFIG.min_negative_z_idio
    assert p.tie_breaker == pytest.approx(2.5)
    assert p.dollar_volume == pytest.approx(98.75 * 15_000.0)
    assert p.max_hold_bars == 9
    assert p.tag == "climax_absorption_long_sector"

    # Universe fallback when stock is outside known sector clusters.
    uni_panel = _make_panel(symbols=("ZZZZ", "AAPL", "MSFT", "GOOGL"), bar_minutes=5, n_bars=78)
    _inject_climax_long(uni_panel, day=12, sym_idx=0, confirm_bar=16)
    uni_props = make_residual_reversion_signal(uni_panel)(_slice_view(uni_panel, day=12, bar=16))
    assert len(uni_props) == 1
    assert uni_props[0].tag == "climax_absorption_long_universe"


def test_supports_dynamic_one_minute_bar_length_and_early_close_max_bars() -> None:
    # 1m panel: warmup=45 bars, horizon k=15 bars, cutoff=60 bars, max_hold=45 bars.
    panel_1m = _make_panel(bar_minutes=1, n_bars=390)
    _inject_climax_long(panel_1m, day=12, sym_idx=0, confirm_bar=60)
    props_1m = make_residual_reversion_signal(panel_1m)(_slice_view(panel_1m, day=12, bar=60))
    assert len(props_1m) == 1
    assert props_1m[0].max_hold_bars == 45

    # Early-close 5m session (max_bars=42): cutoff=12 bars -> entry bar b+1 must be < 30 (b <= 28).
    early_panel = _make_panel(bar_minutes=5, n_bars=78, max_bars_override={12: 42})
    _inject_climax_long(early_panel, day=12, sym_idx=0, confirm_bar=29)
    sig = make_residual_reversion_signal(early_panel)
    assert sig(_slice_view(early_panel, day=12, bar=29)) == []

    _inject_climax_long(early_panel, day=12, sym_idx=0, confirm_bar=28)
    assert len(make_residual_reversion_signal(early_panel)(_slice_view(early_panel, day=12, bar=28))) == 1


@pytest.mark.parametrize(
    ("name", "overrides"),
    [
        ("weak_wick", {"climax_low": 98.25, "climax_close": 98.50, "climax_high": 99.30}),
        ("no_volume_decay", {"climax_vol": 20_000.0, "confirm_vol": 20_000.0}),
        ("lower_low", {"confirm_low": 98.20}),
        ("bearish_confirm", {"confirm_open": 98.80, "confirm_close": 98.75}),
        ("low_climax_rvol", {"climax_vol": 15_000.0, "confirm_vol": 10_000.0}),
        ("low_confirm_dollar_vol", {"confirm_vol": 2_000.0}),
        ("stop_too_wide", {"climax_low": 97.50, "climax_open": 99.10, "climax_high": 99.15, "climax_close": 98.60}),
    ],
)
def test_anti_adverse_selection_filters_reject_bad_setups(name: str, overrides: dict[str, float]) -> None:
    panel = _make_panel(bar_minutes=5, n_bars=78)
    _inject_climax_long(panel, day=12, sym_idx=0, confirm_bar=16, **overrides)
    props = make_residual_reversion_signal(panel)(_slice_view(panel, day=12, bar=16))
    assert props == [], f"expected rejection for {name}"


def test_rejects_warmup_insufficient_history_and_crashing_peer_basket() -> None:
    # Warmup bar (confirm_bar=9 -> climax_bar=8 < warmup_bars=9) rejected.
    panel = _make_panel(bar_minutes=5, n_bars=78)
    _inject_climax_long(panel, day=12, sym_idx=0, confirm_bar=9)
    assert make_residual_reversion_signal(panel)(_slice_view(panel, day=12, bar=9)) == []

    # Insufficient prior history (only 9 prior sessions < min_baseline_sessions=10).
    short_hist = _make_panel(num_days=10, bar_minutes=5, n_bars=78)
    _inject_climax_long(short_hist, day=9, sym_idx=0, confirm_bar=16)
    assert make_residual_reversion_signal(short_hist)(_slice_view(short_hist, day=9, bar=16)) == []

    # Broad peer crash (-100 bp) fails calm-basket gate even though NVDA is lower.
    crash_panel = _make_panel(bar_minutes=5, n_bars=78)
    for peer in (1, 2, 3, 4):
        crash_panel.ohlcvw[12, peer, 15, 3] = 99.00
        crash_panel.ohlcvw[12, peer, 16, 3] = 99.00
    _inject_climax_long(crash_panel, day=12, sym_idx=0, confirm_bar=16)
    assert make_residual_reversion_signal(crash_panel)(_slice_view(crash_panel, day=12, bar=16)) == []


def test_meta_is_excluded_before_issuer_cutover_and_never_leaks_into_baselines() -> None:
    # 15 weekdays starting 2022-05-24 spans across 2022-06-09 cutover.
    symbols = ("META", "AAPL", "MSFT", "GOOGL", "AMZN")
    panel = _make_panel(symbols=symbols, start_date="2022-05-24", num_days=15)
    cutover_idx = next(i for i, d in enumerate(panel.dates) if d >= META_ISSUER_CUTOVER)
    assert cutover_idx >= 10

    # Inject a pre-cutover climax in META; must produce zero signals and NaN baselines.
    pre_idx = cutover_idx - 1
    assert panel.dates[pre_idx] < META_ISSUER_CUTOVER
    assert not bool(panel.eligible_mask[pre_idx, 0])
    baselines = build_causal_baselines(panel)
    assert np.isnan(baselines.sigma_idio[pre_idx, 0])
    # First day on/after cutover must still have NaN META baselines (zero leakage from pre-cutover rows).
    assert np.isnan(baselines.sigma_idio[cutover_idx, 0])
    assert np.isnan(baselines.med_range[cutover_idx, 0])
    assert np.isnan(baselines.med_vol[cutover_idx, 0]).all()

    # Non-META stock (AAPL) still has full valid trailing baselines across cutover.
    assert np.isfinite(baselines.sigma_idio[cutover_idx, 1])

    # Even if a caller passes a forged eligible_mask=True pre-cutover, evaluate_view still blocks META.
    forged = _slice_view(panel, day=pre_idx, bar=16)
    forged_mask = forged.eligible_mask.copy()
    forged_mask[0] = True
    assert evaluate_view(dataclasses.replace(forged, eligible_mask=forged_mask), baselines) == []


def test_deterministic_tie_breaking_orders_by_symbol_ascending() -> None:
    panel = _make_panel(symbols=("NVDA", "AMD", "SMH", "AVGO", "MU", "MRVL"), bar_minutes=5, n_bars=78)
    _inject_climax_long(panel, day=12, sym_idx=0, confirm_bar=16)  # NVDA
    _inject_climax_long(panel, day=12, sym_idx=1, confirm_bar=16)  # AMD
    props = make_residual_reversion_signal(panel)(_slice_view(panel, day=12, bar=16))
    assert len(props) == 2
    assert [panel.symbols[p.symbol_index] for p in props] == ["AMD", "NVDA"]


def test_strict_causality_under_future_bar_and_session_perturbation() -> None:
    panel = _make_panel(num_days=14, bar_minutes=5, n_bars=78)
    _inject_climax_long(panel, day=12, sym_idx=0, confirm_bar=16)
    base_props = make_residual_reversion_signal(panel)(_slice_view(panel, day=12, bar=16))
    assert len(base_props) == 1

    # Perturb future bars (>16) on day 12 and ALL of day 13 including NaN halt dropouts.
    mut_ohlcvw = panel.ohlcvw.copy()
    mut_vol = panel.volume.copy()
    mut_ohlcvw[12, :, 17:] = np.nan
    mut_vol[12, :, 17:] = np.nan
    mut_ohlcvw[13] = 500.0
    mut_vol[13] = 999_999.0
    perturbed = dataclasses.replace(panel, ohlcvw=mut_ohlcvw, volume=mut_vol)

    mut_props = make_residual_reversion_signal(perturbed)(_slice_view(perturbed, day=12, bar=16))
    assert mut_props == base_props


def test_decode_compact_panel_matches_dataset_math_and_fails_closed() -> None:
    dates = np.array(["2022-06-08", "2022-06-09"])
    symbols = np.array(["META", "NVDA"])
    max_bars = np.array([78, 78], dtype=np.int16)
    open_px = np.array([[100.0, 150.0], [100.0, 150.0]], dtype=np.float32)
    rel = np.zeros((2, 2, 78, 5), dtype=np.float16)
    log_vol = np.full((2, 2, 78), np.float16(np.log1p(1_000.0)), dtype=np.float16)

    decoded = decode_compact_panel(
        {
            "dates": dates,
            "symbols": symbols,
            "max_bars": max_bars,
            "open_px": open_px,
            "rel_ohlcvw": rel,
            "log1p_vol": log_vol,
        },
        bar_minutes=5,
    )
    assert decoded.eligible_mask.tolist() == [[False, True], [True, True]]
    assert np.isnan(decoded.ohlcvw[0, 0]).all()
    assert np.isnan(decoded.volume[0, 0]).all()
    assert decoded.ohlcvw[0, 1, 0, 3] == pytest.approx(150.0)
    assert decoded.volume[0, 1, 0] == pytest.approx(float(np.expm1(np.float32(np.float16(np.log1p(1_000.0))))))

    # Finite price at or beyond max_bars fails closed.
    short_max = np.array([42, 78], dtype=np.int16)
    with pytest.raises(ValueError, match="max_bars"):
        decode_compact_panel(
            {
                "dates": dates,
                "symbols": symbols,
                "max_bars": short_max,
                "open_px": open_px,
                "rel_ohlcvw": rel,
                "log1p_vol": log_vol,
            },
            bar_minutes=5,
        )

    # Non-increasing dates and invalid bar_minutes fail closed.
    with pytest.raises(ValueError, match="strictly increasing"):
        decode_compact_panel(
            {
                "dates": dates[::-1],
                "symbols": symbols,
                "max_bars": max_bars,
                "open_px": open_px,
                "rel_ohlcvw": rel,
                "log1p_vol": log_vol,
            },
            bar_minutes=5,
        )
    with pytest.raises(ValueError, match="bar_minutes"):
        decode_compact_panel(
            {
                "dates": dates,
                "symbols": symbols,
                "max_bars": max_bars,
                "open_px": open_px,
                "rel_ohlcvw": rel,
                "log1p_vol": log_vol,
            },
            bar_minutes=0,
        )


def test_panel_free_prior_slice_mode_matches_precomputed_and_recomputes_on_mutation() -> None:
    panel = _make_panel(num_days=14, bar_minutes=5, n_bars=78)
    _inject_climax_long(panel, day=12, sym_idx=0, confirm_bar=16)

    precomputed = make_residual_reversion_signal(panel)
    panel_free = make_residual_reversion_signal()

    view = _slice_view(panel, day=12, bar=16)
    expected = precomputed(view)
    actual = panel_free(view)
    assert len(actual) == 1
    assert actual == expected

    # Mutating prior-session volume in a copied buffer invalidates the 1-entry cache and suppresses RVOL climax.
    mut_vol = panel.volume.copy()
    mut_vol[:12, 0, :] = 30_000.0
    mut_panel = dataclasses.replace(panel, volume=mut_vol)
    assert panel_free(_slice_view(mut_panel, day=12, bar=16)) == []

    # Forged prior_eligible_mask=True on META before 2022-06-09 still cannot leak into post-cutover baselines.
    symbols = ("META", "AAPL", "MSFT", "GOOGL", "AMZN")
    meta_panel = _make_panel(symbols=symbols, start_date="2022-05-24", num_days=15)
    cutover_idx = next(i for i, d in enumerate(meta_panel.dates) if d >= META_ISSUER_CUTOVER)
    _inject_climax_long(meta_panel, day=cutover_idx, sym_idx=0, confirm_bar=16)
    forged_view = _slice_view(meta_panel, day=cutover_idx, bar=16)
    forged_prior_elig = np.ones_like(forged_view.prior_eligible_mask, dtype=np.bool_)
    forged_view = dataclasses.replace(forged_view, prior_eligible_mask=forged_prior_elig)
    assert make_residual_reversion_signal()(forged_view) == []

    # Missing prior_* slices fail closed when panel is omitted.
    no_prior = dataclasses.replace(view, prior_ohlcvw=None, prior_volume=None)
    with pytest.raises(ValueError, match="prior_"):
        make_residual_reversion_signal()(no_prior)
