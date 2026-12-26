"""Unit and strict bitwise causality tests for ALPHA-15 EDGAR PEAD + EAP models."""

from __future__ import annotations

import numpy as np
import pytest

from bayn_research.kernels import rolling_pca_residuals
from bayn_research.models.edgar_pead import (
    CausalEapWindows,
    PeadConfig,
    QuoteSnapshot,
    account_roundtrip_trade,
    align_edgar_filings_to_sessions,
    align_edgar_intraday_events,
    blend_and_rebalance_weights,
    build_eap_weights,
    build_pead_weights,
    check_intrabar_exit,
    compute_causal_eap_windows,
    compute_pca_shock_features,
    evaluate_causal_quote_entry,
    parse_edgar_acceptance_et,
    rolling_pca_residuals_fast,
    shift_edgar_events_for_placebo,
    shift_edgar_panel_for_placebo,
)


def _business_dates(start: str, count: int) -> tuple[str, ...]:
    d = np.datetime64(start, "D")
    out: list[str] = []
    while len(out) < count:
        if np.is_busday(d):
            out.append(str(d))
        d += np.timedelta64(1, "D")
    return tuple(out)


def test_parse_edgar_acceptance_et_handles_dst_and_after_hours_cutoff() -> None:
    # Winter (EST = UTC-5): 21:31 UTC -> 16:31 ET (after close)
    d1, after1 = parse_edgar_acceptance_et("2023-01-26T21:31:00.000Z", "2023-01-26")
    assert d1 == "2023-01-26"
    assert after1 is True

    # Winter (EST = UTC-5): 13:05 UTC -> 08:05 ET (before close)
    d2, after2 = parse_edgar_acceptance_et("2023-01-26T13:05:00.000Z", "2023-01-26")
    assert d2 == "2023-01-26"
    assert after2 is False

    # Summer (EDT = UTC-4): 20:00:00 UTC -> 16:00:00 ET (exact close -> after close!)
    d3, after3 = parse_edgar_acceptance_et("2023-07-27T20:00:00.000Z", "2023-07-27")
    assert d3 == "2023-07-27"
    assert after3 is True

    # Summer (EDT = UTC-4): 19:59:59 UTC -> 15:59:59 ET (before close)
    d4, after4 = parse_edgar_acceptance_et("2023-07-27T19:59:59.000Z", "2023-07-27")
    assert d4 == "2023-07-27"
    assert after4 is False

    # Missing acceptance timestamp conservatively maps to after-close
    d5, after5 = parse_edgar_acceptance_et("", "2023-07-27")
    assert d5 == "2023-07-27"
    assert after5 is True


def test_edgar_alignment_maps_after_hours_and_enforces_cutoff() -> None:
    dates = ("2023-01-25", "2023-01-26", "2023-01-27", "2023-01-30", "2023-01-31")
    symbols = ("AAPL", "MSFT")
    filings = {
        "AAPL": [
            # After-hours on Jan 26 (16:30 EST = 21:30 UTC) -> reaction session is Jan 27
            {
                "form": "8-K",
                "filingDate": "2023-01-26",
                "acceptanceDateTime": "2023-01-26T21:30:00.000Z",
                "items": ["2.02", "9.01"],
            },
            # Non-earnings 8-K (Item 5.02 only) MUST be ignored
            {
                "form": "8-K",
                "filingDate": "2023-01-25",
                "acceptanceDateTime": "2023-01-25T14:00:00.000Z",
                "items": ["5.02"],
            },
            # 10-Q pre-market Jan 30 (08:30 EST = 13:30 UTC) -> reaction session is Jan 30
            {
                "form": "10-Q",
                "filingDate": "2023-01-30",
                "acceptanceDateTime": "2023-01-30T13:30:00.000Z",
                "items": [],
            },
            # Future filing after cutoff -> MUST be excluded
            {
                "form": "8-K",
                "filingDate": "2024-02-01",
                "acceptanceDateTime": "2024-02-01T21:30:00.000Z",
                "items": ["2.02"],
            },
        ],
        "MSFT": [
            # Saturday filing -> next trading session Monday Jan 30
            {
                "form": "10-K",
                "filingDate": "2023-01-28",
                "acceptanceDateTime": "2023-01-28T15:00:00.000Z",
                "items": [],
            },
        ],
    }

    panel = align_edgar_filings_to_sessions(dates, symbols, filings, cutoff_date="2023-01-31")
    assert panel.is_8k_202[:, 0].tolist() == [False, False, True, False, False]
    assert panel.is_10qk[:, 0].tolist() == [False, False, False, True, False]
    assert panel.is_earnings_filing[:, 0].tolist() == [False, False, True, True, False]
    assert panel.is_10qk[:, 1].tolist() == [False, False, False, True, False]
    # 8-K on Jan 27 and 10-Q on Jan 30 collapse into ONE quarterly episode on Jan 27
    assert panel.episode_dates_by_symbol["AAPL"] == ("2023-01-27",)
    assert panel.episode_dates_by_symbol["MSFT"] == ("2023-01-30",)


def test_rolling_pca_residuals_fast_matches_reference_kernel() -> None:
    rng = np.random.default_rng(7)
    t_len, a_len = 80, 14
    factors = rng.normal(0.0, 0.015, size=(t_len, 3))
    betas = rng.normal(0.0, 1.0, size=(3, a_len))
    rets = factors @ betas + rng.normal(0.0, 0.005, size=(t_len, a_len))
    # Inject a partial-history asset (listed partway through)
    rets[:12, 0] = np.nan

    ref_res, ref_load = rolling_pca_residuals(rets, window=30, n_components=3, lag_loadings=True, return_loadings=True)
    fast_res, fast_load = rolling_pca_residuals_fast(
        rets,
        window=30,
        n_components=3,
        lag_loadings=True,
        min_valid_assets=5,
        device="cpu",
    )

    assert np.array_equal(np.isfinite(ref_res), np.isfinite(fast_res))
    mask = np.isfinite(ref_res)
    np.testing.assert_allclose(fast_res[mask], ref_res[mask], atol=1e-11, rtol=1e-10)
    # Check subspace projection equivalence (loadings may differ by sign only on tied eigenvalues)
    valid_rows = np.all(np.isfinite(ref_load), axis=(1, 2))
    for t in np.flatnonzero(valid_rows):
        p_ref = ref_load[t] @ ref_load[t].T
        p_fast = fast_load[t] @ fast_load[t].T
        np.testing.assert_allclose(p_fast, p_ref, atol=1e-10, rtol=1e-10)


def test_edgar_pead_and_eap_are_strictly_bitwise_causal() -> None:
    rng = np.random.default_rng(1234)
    t_len, a_len = 260, 24
    dates = _business_dates("2021-01-04", t_len)
    symbols = tuple(f"S{i:02d}" for i in range(a_len))
    sectors = tuple(f"SEC{i % 4}" for i in range(a_len))

    closes = 100.0 * np.exp(np.cumsum(rng.normal(0.0002, 0.014, size=(t_len, a_len)), axis=0))
    opens = closes * (1.0 + rng.normal(0.0, 0.002, size=(t_len, a_len)))
    highs = np.maximum(opens, closes) * (1.0 + np.abs(rng.normal(0.0, 0.005, size=(t_len, a_len))))
    lows = np.minimum(opens, closes) * (1.0 - np.abs(rng.normal(0.0, 0.005, size=(t_len, a_len))))
    volumes = np.exp(rng.normal(14.0, 0.3, size=(t_len, a_len)))
    returns = np.zeros_like(closes)
    returns[1:] = closes[1:] / closes[:-1] - 1.0

    # Seed quarterly earnings filings including pre-sample 2020 history + periodic shocks
    filings: dict[str, list[dict[str, object]]] = {}
    for ai, sym in enumerate(symbols):
        offset = ai % 10
        sym_filings: list[dict[str, object]] = [
            {
                "form": "8-K",
                "filingDate": f"2020-02-{10 + offset:02d}",
                "acceptanceDateTime": f"2020-02-{10 + offset:02d}T21:30:00.000Z",
                "items": ["2.02"],
            },
            {
                "form": "8-K",
                "filingDate": f"2020-05-{10 + offset:02d}",
                "acceptanceDateTime": f"2020-05-{10 + offset:02d}T21:30:00.000Z",
                "items": ["2.02"],
            },
            {
                "form": "8-K",
                "filingDate": f"2020-08-{10 + offset:02d}",
                "acceptanceDateTime": f"2020-08-{10 + offset:02d}T21:30:00.000Z",
                "items": ["2.02"],
            },
            {
                "form": "8-K",
                "filingDate": f"2020-11-{10 + offset:02d}",
                "acceptanceDateTime": f"2020-11-{10 + offset:02d}T21:30:00.000Z",
                "items": ["2.02"],
            },
        ]
        for t_ev in (90 + offset, 155 + offset, 220 + offset):
            if t_ev < t_len:
                sym_filings.append(
                    {
                        "form": "8-K",
                        "filingDate": dates[t_ev],
                        "acceptanceDateTime": f"{dates[t_ev]}T13:00:00.000Z",
                        "items": ["2.02"],
                    }
                )
                # Inject realistic earnings surprise + volume surge
                sign = 1.0 if ai % 2 == 0 else -1.0
                returns[t_ev, ai] += sign * 0.08
                volumes[t_ev, ai] *= 4.0
        filings[sym] = sym_filings

    # Perturb ALL future bars AND future filings strictly after cutoff index t_cut
    t_cut = 180
    returns_p = returns.copy()
    volumes_p = volumes.copy()
    opens_p = opens.copy()
    highs_p = highs.copy()
    lows_p = lows.copy()
    closes_p = closes.copy()
    returns_p[t_cut + 1 :] = rng.normal(0.0, 0.09, size=(t_len - t_cut - 1, a_len))
    volumes_p[t_cut + 1 :] *= 7.5
    closes_p[t_cut + 1 :] *= 1.35
    opens_p[t_cut + 1 :] *= 1.35
    highs_p[t_cut + 1 :] *= 1.40
    lows_p[t_cut + 1 :] *= 1.30

    filings_p = {
        sym: [row for row in rows if str(row["filingDate"]) <= dates[t_cut]]
        + [
            {
                "form": "8-K",
                "filingDate": dates[min(t_len - 1, t_cut + 5)],
                "acceptanceDateTime": f"{dates[min(t_len - 1, t_cut + 5)]}T13:00:00.000Z",
                "items": ["2.02"],
            }
        ]
        for sym, rows in filings.items()
    }

    panel_a = align_edgar_filings_to_sessions(dates, symbols, filings)
    panel_b = align_edgar_filings_to_sessions(dates, symbols, filings_p)
    assert np.array_equal(panel_a.is_earnings_filing[: t_cut + 1], panel_b.is_earnings_filing[: t_cut + 1])

    eap_a = compute_causal_eap_windows(dates, symbols, panel_a.episode_dates_by_symbol, method="hybrid")
    eap_b = compute_causal_eap_windows(dates, symbols, panel_b.episode_dates_by_symbol, method="hybrid")
    np.testing.assert_array_equal(eap_a.busdays_to_expected[: t_cut + 1], eap_b.busdays_to_expected[: t_cut + 1])

    feat_a = compute_pca_shock_features(
        returns,
        volumes,
        opens=opens,
        highs=highs,
        lows=lows,
        closes=closes,
        pca_window=40,
        n_components=4,
        z_window=20,
        vol_window=10,
        gk_window=10,
        min_valid_assets=10,
        device="cpu",
    )
    feat_b = compute_pca_shock_features(
        returns_p,
        volumes_p,
        opens=opens_p,
        highs=highs_p,
        lows=lows_p,
        closes=closes_p,
        pca_window=40,
        n_components=4,
        z_window=20,
        vol_window=10,
        gk_window=10,
        min_valid_assets=10,
        device="cpu",
    )
    np.testing.assert_array_equal(feat_a.residuals[: t_cut + 1], feat_b.residuals[: t_cut + 1])
    np.testing.assert_array_equal(feat_a.resid_z[: t_cut + 1], feat_b.resid_z[: t_cut + 1])
    np.testing.assert_array_equal(feat_a.rel_vol[: t_cut + 1], feat_b.rel_vol[: t_cut + 1])
    assert feat_a.gk_vol is not None and feat_b.gk_vol is not None
    np.testing.assert_array_equal(feat_a.gk_vol[: t_cut + 1], feat_b.gk_vol[: t_cut + 1])

    for neut in ("equal_dollar_ls", "pca_neutral_ls", "sector_pca_neutral_ls"):
        cfg = PeadConfig(
            event_filter="edgar_all",
            z_threshold=2.0,
            rel_vol_min=2.0,
            hold_days=10,
            scoring="z_vol_scaled",
            decay="linear",
            neutralization=neut,
            min_side_breadth=2,
            min_active_breadth=2,
        )
        w_pead_a = build_pead_weights(feat_a, cfg, edgar_panel=panel_a, sector_ids=sectors)
        w_pead_b = build_pead_weights(feat_b, cfg, edgar_panel=panel_b, sector_ids=sectors)
        np.testing.assert_array_equal(w_pead_a[: t_cut + 1], w_pead_b[: t_cut + 1])
        # Verify strict dollar neutrality on every session
        assert np.max(np.abs(np.sum(w_pead_a, axis=1))) < 1e-10
        assert float(np.sum(np.abs(w_pead_a))) > 0.0

    w_eap_a = build_eap_weights(
        eap_a,
        min_lead_busdays=1,
        max_lead_busdays=5,
        sector_ids=sectors,
        factor_loadings=feat_a.loadings,
        gk_vol=feat_a.gk_vol,
        min_announcers=2,
        min_breadth_scale=4,
    )
    w_eap_b = build_eap_weights(
        eap_b,
        min_lead_busdays=1,
        max_lead_busdays=5,
        sector_ids=sectors,
        factor_loadings=feat_b.loadings,
        gk_vol=feat_b.gk_vol,
        min_announcers=2,
        min_breadth_scale=4,
    )
    np.testing.assert_array_equal(w_eap_a[: t_cut + 1], w_eap_b[: t_cut + 1])
    assert np.max(np.abs(np.sum(w_eap_a, axis=1))) < 1e-10
    assert float(np.sum(np.abs(w_eap_a))) > 0.0

    # Verify GP-rebalanced PEAD + EAP blend is bitwise causal and dollar-neutral
    cfg_edgar = PeadConfig(event_filter="edgar_all", z_threshold=2.0, rel_vol_min=2.0, hold_days=10)
    w_p_a = build_pead_weights(feat_a, cfg_edgar, edgar_panel=panel_a)
    w_p_b = build_pead_weights(feat_b, cfg_edgar, edgar_panel=panel_b)
    blend_a = blend_and_rebalance_weights(
        w_p_a, w_eap_a, eap_alpha=0.25, gp_risk_aversion=1.0, gp_impact_cost=0.5, gp_no_trade_band=0.002
    )
    blend_b = blend_and_rebalance_weights(
        w_p_b, w_eap_b, eap_alpha=0.25, gp_risk_aversion=1.0, gp_impact_cost=0.5, gp_no_trade_band=0.002
    )
    np.testing.assert_array_equal(blend_a[: t_cut + 1], blend_b[: t_cut + 1])
    assert np.max(np.abs(np.sum(blend_a, axis=1))) < 1e-10

    # Non-earnings ablation must be disjoint from EDGAR-verified triggers on earnings dates
    cfg_non = PeadConfig(event_filter="non_earnings", z_threshold=2.0, rel_vol_min=2.0, hold_days=1, edgar_post_lag=0)
    w_non = build_pead_weights(feat_a, cfg_non, edgar_panel=panel_a)
    # On exact filing dates, non_earnings weight must be zero for announcing stocks
    assert np.all(w_non[panel_a.is_earnings_filing] == 0.0)


def test_blend_exit_zero_targets_prevents_zombie_dust_and_stays_causal() -> None:
    aim = np.zeros((10, 4), dtype=np.float64)
    aim[1:4] = [0.25, -0.25, 0.0, 0.0]
    aim[4:] = 0.0
    aim_p = aim.copy()
    aim_p[6:] = [0.0, 0.0, 0.5, -0.5]

    w_zombie = blend_and_rebalance_weights(aim, gp_no_trade_band=0.005, exit_zero_targets=False)
    w_clean = blend_and_rebalance_weights(aim, gp_no_trade_band=0.005, exit_zero_targets=True)
    w_clean_p = blend_and_rebalance_weights(aim_p, gp_no_trade_band=0.005, exit_zero_targets=True)

    # Without exit_zero_targets, L1 no-trade band retains residual dust after aim returns to 0
    assert np.max(np.abs(w_zombie[4:])) > 0.0
    # With exit_zero_targets=True, expired positions flatten cleanly to exact zero and remain bitwise causal
    np.testing.assert_array_equal(w_clean[4:], np.zeros((6, 4), dtype=np.float64))
    np.testing.assert_array_equal(w_clean[:6], w_clean_p[:6])
    assert np.max(np.abs(np.sum(w_clean, axis=1))) < 1e-10

    # exit_zero_targets=True must also flatten immediately when gp_impact_cost > 0 and gp_no_trade_band == 0
    w_impact_exit = blend_and_rebalance_weights(aim, gp_impact_cost=0.5, gp_no_trade_band=0.0, exit_zero_targets=True)
    np.testing.assert_array_equal(w_impact_exit[4:], np.zeros((6, 4), dtype=np.float64))


def test_blend_feeds_neutralized_holdings_into_next_rebalance_state() -> None:
    aim = np.array([[0.6, -0.3, -0.3], [0.6, -0.3, -0.3]], dtype=np.float64)
    w = blend_and_rebalance_weights(aim, gp_no_trade_band=0.2, re_neutralize_dollar=True)
    # Step 0 soft-thresholds to [0.4, -0.1, -0.1], then re-neutralizes by -0.2/3 to [1/3, -1/6, -1/6].
    np.testing.assert_allclose(w[0], [1.0 / 3.0, -1.0 / 6.0, -1.0 / 6.0], atol=1e-12)
    # Step 1 must rebalance from w[0] (|0.6 - 1/3| = 0.2667 > 0.2), not from uncorrected [0.4, -0.1, -0.1].
    assert w[1, 0] > w[0, 0] + 0.04
    assert abs(float(np.sum(w[1]))) < 1e-10


def test_delayed_edgar_confirmation_consumes_shock_once() -> None:
    from bayn_research.models.edgar_pead import _compute_trigger_matrix

    z = np.zeros((8, 1), dtype=np.float64)
    rv = np.ones((8, 1), dtype=np.float64)
    edgar_all = np.zeros((8, 1), dtype=bool)
    # Single unconfirmed shock at t=2, followed by an 8-K at t=3 and a 10-Q at t=4
    z[2, 0] = 4.5
    rv[2, 0] = 3.0
    edgar_all[3, 0] = True
    edgar_all[4, 0] = True

    cfg = PeadConfig(
        event_filter="edgar_all",
        z_threshold=3.5,
        rel_vol_min=2.5,
        scoring="z_magnitude",
        edgar_post_lag=1,
        edgar_confirm_lag=2,
    )
    triggers = _compute_trigger_matrix(z, rv, None, None, edgar_all, cfg)
    assert triggers[3, 0] == pytest.approx(4.5)
    # Shock at t=2 was already consumed at t=3; filing at t=4 must NOT re-trigger it.
    assert triggers[4, 0] == 0.0
    assert int(np.count_nonzero(triggers)) == 1


def test_align_edgar_filings_honors_early_close_and_custom_session_cutoffs() -> None:
    dates = ["2024-07-02", "2024-07-03", "2024-07-05", "2024-07-08"]
    filings = {
        "AAA": [
            # 14:00 ET on 2024-07-03 (NYSE 13:00 ET early close) -> must roll to 2024-07-05
            {
                "form": "8-K",
                "items": ["2.02"],
                "filingDate": "2024-07-03",
                "acceptanceDateTime": "2024-07-03T18:00:00.000Z",
            },
            # 12:30 ET on 2024-07-03 -> still before 13:00 ET close -> stays on 2024-07-03
            {
                "form": "10-Q",
                "items": [],
                "filingDate": "2024-07-03",
                "acceptanceDateTime": "2024-07-03T16:30:00.000Z",
            },
        ],
    }
    panel = align_edgar_filings_to_sessions(dates, ["AAA"], filings)
    assert bool(panel.is_10qk[1, 0]) is True  # 2024-07-03 before 13:00 ET
    assert bool(panel.is_8k_202[1, 0]) is False  # NOT leaked onto 2024-07-03
    assert bool(panel.is_8k_202[2, 0]) is True  # rolled causally to 2024-07-05

    # Explicit per-session override also shifts a regular day's close cutoff
    custom_panel = align_edgar_filings_to_sessions(
        dates,
        ["AAA"],
        {
            "AAA": [
                {
                    "form": "8-K",
                    "items": ["2.02"],
                    "filingDate": "2024-07-05",
                    "acceptanceDateTime": "2024-07-05T19:00:00.000Z",  # 15:00 ET
                }
            ]
        },
        session_close_cutoffs_et={"2024-07-05": (14, 30)},
    )
    assert bool(custom_panel.is_8k_202[2, 0]) is False
    assert bool(custom_panel.is_8k_202[3, 0]) is True


def test_build_eap_weights_counts_eligible_announcers_after_factor_filter() -> None:
    # 10 stocks: 3 announcers in window, but 2 lack finite loadings -> 1 eligible (< min_announcers=3)
    bd = np.full((1, 10), np.nan, dtype=np.float64)
    bd[0, :3] = 3.0
    eap = CausalEapWindows(
        busdays_to_expected=bd,
        days_since_last_episode=np.full((1, 10), 85.0, dtype=np.float64),
        method="hybrid",
    )
    fl = np.ones((1, 10, 1), dtype=np.float64)
    fl[0, 1, 0] = np.nan
    fl[0, 2, 0] = np.nan

    w = build_eap_weights(eap, factor_loadings=fl, min_announcers=3)
    np.testing.assert_array_equal(w, np.zeros((1, 10), dtype=np.float64))


def test_build_pead_rejects_invalid_config() -> None:
    dummy = np.zeros((10, 4), dtype=np.float64)
    feat = compute_pca_shock_features(
        dummy,
        np.ones_like(dummy),
        pca_window=3,
        n_components=1,
        z_window=2,
        vol_window=2,
        min_valid_assets=2,
        device="cpu",
    )
    with pytest.raises(ValueError, match="edgar_all"):
        build_pead_weights(feat, PeadConfig(event_filter="edgar_all"), edgar_panel=None)
    with pytest.raises(ValueError, match="hold_days"):
        build_pead_weights(feat, PeadConfig(event_filter="all", hold_days=0))


def test_ancient_events_never_enter_first_session_and_holiday_rollover_uses_calendar() -> None:
    full_calendar = ("2023-12-27", "2023-12-28", "2023-12-29", "2024-01-02", "2024-01-03", "2024-01-04")
    panel_dates = ("2024-01-02", "2024-01-03", "2024-01-04")
    filings = {
        "AAPL": [
            # Ancient 2018 & 2023-12-28 filings MUST NOT enter 2024-01-02
            {
                "accession": "0001-18-000001",
                "form": "8-K",
                "items": ["2.02"],
                "filingDate": "2018-11-01",
                "acceptanceDateTime": "2018-11-01T21:00:00.000Z",
            },
            {
                "accession": "0001-23-000002",
                "form": "10-Q",
                "items": [],
                "filingDate": "2023-12-28",
                "acceptanceDateTime": "2023-12-28T21:30:00.000Z",
            },
            # After close on Fri 2023-12-29 (Mon 2024-01-01 is holiday) -> rolls cleanly to 2024-01-02
            {
                "accession": "0001-23-000003",
                "form": "8-K",
                "items": ["2.02"],
                "filingDate": "2023-12-29",
                "acceptanceDateTime": "2023-12-29T21:15:00.000Z",
            },
        ]
    }
    daily = align_edgar_filings_to_sessions(panel_dates, ["AAPL"], filings, calendar_dates=full_calendar)
    assert daily.is_8k_202[:, 0].tolist() == [True, False, False]
    assert daily.is_10qk[:, 0].tolist() == [False, False, False]
    assert daily.episode_dates_by_symbol["AAPL"] == ("2018-11-02", "2023-12-29")

    intraday = align_edgar_intraday_events(panel_dates, ["AAPL"], filings, calendar_dates=full_calendar)
    assert [(e.accession, e.effective_session_date, e.timing_bucket, e.eligible_minute_et) for e in intraday] == [
        ("0001-23-000003", "2024-01-02", "OVERNIGHT_PRE_OPEN", 0)
    ]

    # Without full calendar, ancient events still cannot enter 2024-01-02
    intraday_no_cal = align_edgar_intraday_events(panel_dates, ["AAPL"], filings)
    assert intraday_no_cal == ()


def test_intraday_rth_timing_early_close_missing_stamp_and_filing_date_bound() -> None:
    dates = ("2024-07-02", "2024-07-03", "2024-07-05", "2024-07-08")
    filings = {
        "NVDA": [
            # RTH 10:02:15 EDT (14:02:15 UTC) on 2024-07-02 + 60s latency = 10:03:15
            # -> minute 34 on 1m bars, minute 35 on 5m bars
            {
                "accession": "acc-rth",
                "form": "8-K",
                "items": ["2.02"],
                "filingDate": "2024-07-02",
                "acceptanceDateTime": "2024-07-02T14:02:15.000Z",
            },
            # 12:56:00 EDT (16:56:00 UTC) on 2024-07-03 early close (13:00 ET) -> rolls to 2024-07-05
            {
                "accession": "acc-early",
                "form": "10-Q",
                "items": [],
                "filingDate": "2024-07-03",
                "acceptanceDateTime": "2024-07-03T16:56:00.000Z",
            },
            # Missing acceptance timestamp -> fail-closed after-close on filingDate -> 2024-07-08
            {
                "accession": "acc-missing",
                "form": "8-K",
                "items": ["2.02"],
                "filingDate": "2024-07-05",
                "acceptanceDateTime": None,
            },
            # Anomalous acceptanceDateTime earlier than filingDate -> clamped >= filingDate (2024-07-08)
            {
                "accession": "acc-anomalous",
                "form": "10-K",
                "items": [],
                "filingDate": "2024-07-08",
                "acceptanceDateTime": "2024-07-02T13:00:00.000Z",
            },
        ]
    }
    ev_1m = align_edgar_intraday_events(dates, ["NVDA"], filings, bar_minutes=1, decision_latency_seconds=60)
    assert [(e.accession, e.effective_session_date, e.timing_bucket, e.eligible_minute_et) for e in ev_1m] == [
        ("acc-rth", "2024-07-02", "INTRADAY_RTH", 34),
        ("acc-early", "2024-07-05", "OVERNIGHT_PRE_OPEN", 0),
        ("acc-anomalous", "2024-07-08", "OVERNIGHT_PRE_OPEN", 0),
        ("acc-missing", "2024-07-08", "OVERNIGHT_PRE_OPEN", 0),
    ]
    ev_5m = align_edgar_intraday_events(dates, ["NVDA"], filings, bar_minutes=5, decision_latency_seconds=60)
    assert ev_5m[0].eligible_minute_et == 35
    assert ev_5m[0].timing_bucket == "INTRADAY_RTH"


def test_placebo_controls_are_strictly_causal_and_never_wrap_future_filings() -> None:
    dates = _business_dates("2024-06-18", 20)
    cut_idx = 10
    base_filings = {
        "AMD": [
            {
                "accession": "acc-1",
                "form": "8-K",
                "items": ["2.02"],
                "filingDate": dates[2],
                "acceptanceDateTime": f"{dates[2]}T12:00:00.000Z",
            },
            {
                "accession": "acc-late",
                "form": "8-K",
                "items": ["2.02"],
                "filingDate": dates[18],
                "acceptanceDateTime": f"{dates[18]}T12:00:00.000Z",
            },
        ]
    }
    perturbed_filings = {
        "AMD": [
            *base_filings["AMD"],
            {
                "accession": "acc-future-1",
                "form": "10-Q",
                "items": [],
                "filingDate": dates[cut_idx + 1],
                "acceptanceDateTime": f"{dates[cut_idx + 1]}T12:00:00.000Z",
            },
            {
                "accession": "acc-out-of-panel",
                "form": "8-K",
                "items": ["2.02"],
                "filingDate": "2026-11-01",
                "acceptanceDateTime": "2026-11-01T21:00:00.000Z",
            },
        ]
    }

    ev_base = align_edgar_intraday_events(dates, ["AMD"], base_filings)
    ev_pert = align_edgar_intraday_events(dates, ["AMD"], perturbed_filings)
    with pytest.raises(ValueError, match=">= 1"):
        shift_edgar_events_for_placebo(ev_base, dates, shift_sessions=-7)

    pl_base = shift_edgar_events_for_placebo(ev_base, dates, shift_sessions=5)
    pl_pert = shift_edgar_events_for_placebo(ev_pert, dates, shift_sessions=5)
    # acc-late (idx 18 + 5 >= 20) and acc-out-of-panel MUST be dropped, never wrapped
    assert [e.session_idx for e in pl_base] == [7]
    # Future filing injection after cut_idx leaves prefix [0..cut_idx] bitwise identical
    assert [e for e in pl_base if e.session_idx <= cut_idx] == [e for e in pl_pert if e.session_idx <= cut_idx]

    panel_base = align_edgar_filings_to_sessions(dates, ["AMD"], base_filings)
    panel_pert = align_edgar_filings_to_sessions(dates, ["AMD"], perturbed_filings)
    with pytest.raises(ValueError, match=">= 1"):
        shift_edgar_panel_for_placebo(panel_base, shift_sessions=0)
    sp_base = shift_edgar_panel_for_placebo(panel_base, shift_sessions=5)
    sp_pert = shift_edgar_panel_for_placebo(panel_pert, shift_sessions=5)
    assert np.array_equal(sp_base.is_earnings_filing[: cut_idx + 1], sp_pert.is_earnings_filing[: cut_idx + 1])
    assert int(sp_base.is_earnings_filing[:5].sum()) == 0
    assert int(sp_base.is_earnings_filing[7, 0]) == 1

    # RTH event shifted onto NYSE 13:00 ET early close (2024-07-03) past 12:55 cutoff is dropped
    rth_dates = ("2024-07-01", "2024-07-02", "2024-07-03")
    rth_ev = align_edgar_intraday_events(
        rth_dates,
        ["AMD"],
        {
            "AMD": [
                {
                    "accession": "acc-pm",
                    "form": "8-K",
                    "items": ["2.02"],
                    "filingDate": "2024-07-01",
                    "acceptanceDateTime": "2024-07-01T18:00:00.000Z",  # 14:00 EDT (min 270)
                }
            ]
        },
        bar_minutes=1,
    )
    assert shift_edgar_events_for_placebo(rth_ev, rth_dates, shift_sessions=2) == ()


def test_quote_accounting_rejects_zero_depth_avoids_double_spread_and_checks_entry_bar() -> None:
    # 1. Zero contra-side displayed size MUST reject (never bypass size cap)
    zero_buy = evaluate_causal_quote_entry(
        1,
        100.0,
        25_000.0,
        100_000.0,
        entry_quote=QuoteSnapshot(bid=100.0, ask=100.10, bid_size=500, ask_size=0),
        max_quote_spread_bps=25.0,
    )
    assert not zero_buy.admitted
    assert zero_buy.reject_reason == "ZERO_DISPLAYED_DEPTH"
    assert zero_buy.shares == 0

    zero_sell = evaluate_causal_quote_entry(
        -1,
        100.0,
        25_000.0,
        100_000.0,
        entry_quote=QuoteSnapshot(bid=100.0, ask=100.10, bid_size=0, ask_size=500),
        max_quote_spread_bps=25.0,
    )
    assert not zero_sell.admitted
    assert zero_sell.reject_reason == "ZERO_DISPLAYED_DEPTH"

    # 2. Unchanged 100/101 quote-crossed roundtrip loses $1/share ONCE (never $2/share)
    q = QuoteSnapshot(bid=100.0, ask=101.0, bid_size=100, ask_size=100)
    entry = evaluate_causal_quote_entry(
        1,
        100.5,
        25_000.0,
        100_000.0,
        entry_quote=q,
        max_quote_spread_bps=200.0,
    )
    assert entry.admitted and entry.shares == 100 and entry.entry_price == 101.0
    acct = account_roundtrip_trade(1, entry, 100.5, fees_usd=0.25, exit_quote=q, expect_exit_quote=True)
    assert acct.full_quote_roundtrip is True
    assert acct.exit_quote_missing is False
    assert acct.exit_price == 100.0
    assert acct.gross_pnl_usd == pytest.approx(-100.0)
    assert acct.explicit_slippage_usd == pytest.approx(0.0)
    assert acct.spread_diagnostic_usd == pytest.approx(100.0)
    assert acct.net_pnl_usd == pytest.approx(-100.25)

    # 3. Missing exit quote MUST NOT fabricate quote_crossed=True or full_quote_roundtrip=True
    acct_miss = account_roundtrip_trade(
        1, entry, 100.5, fees_usd=0.25, exit_quote=None, expect_exit_quote=True, fallback_cost_bps_per_side=3.0
    )
    assert acct_miss.exit_quote_crossed is False
    assert acct_miss.full_quote_roundtrip is False
    assert acct_miss.exit_quote_missing is True
    assert acct_miss.explicit_slippage_usd == pytest.approx(100.5 * 100 * 3.0 / 10_000.0)

    # 4. Prior-completed-minute spread gate fails closed when missing or above cap
    miss_sp = evaluate_causal_quote_entry(
        1, 100.0, 25_000.0, 100_000.0, prior_completed_spread_bps=None, require_prior_completed_spread=True
    )
    assert not miss_sp.admitted and miss_sp.reject_reason == "PRIOR_SPREAD_MISSING"
    wide_sp = evaluate_causal_quote_entry(
        1, 100.0, 25_000.0, 100_000.0, prior_completed_spread_bps=30.0, max_prior_spread_bps=25.0
    )
    assert not wide_sp.admitted and wide_sp.reject_reason == "PRIOR_SPREAD_CAP"

    # 5. Entry-bar stop breach followed by recovery MUST stop out (not survive!)
    assert check_intrabar_exit(1, 104.0, 106.0, 90.0, 100.0, 110.0, is_entry_bar=True) == ("STOP", 100.0)
    assert check_intrabar_exit(1, 98.0, 102.0, 97.0, 100.0, 110.0, is_entry_bar=False) == ("STOP_GAP", 98.0)
    assert check_intrabar_exit(-1, 100.0, 105.0, 95.0, 102.0, 96.0, is_entry_bar=True) == ("STOP", 102.0)
