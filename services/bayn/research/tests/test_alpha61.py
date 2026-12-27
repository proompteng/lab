"""Causal features, hard trading limits, and byte binding for the ALPHA-61 evidence path."""

from dataclasses import replace

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SESSIONS, STOCKS  # noqa: E402
from bayn_research.models.alpha42_features import Panel, read_panel  # noqa: E402
from bayn_research.studies.alpha61.alpha61_ca5 import (  # noqa: E402
    CausalConv,
    ConditionalAutoencoder,
    holding_cost_path,
    pool_book,
    tranche,
)
from bayn_research.studies.alpha61.alpha61_fit import LABEL_END, VINTAGE, eligible_origins  # noqa: E402
from bayn_research.studies.alpha61.alpha61_formal import (  # noqa: E402
    canonical_bytes,
    hash_bytes,
    read_phases,
    verify_checkpoint,
)
from bayn_research.studies.alpha61.alpha61_graph import plan  # noqa: E402
from bayn_research.studies.alpha61.alpha61_panel import Inputs, exposure_basis, features, save_npz  # noqa: E402
from bayn_research.studies.alpha61.alpha61_protocol import (  # noqa: E402
    CADENCE,
    COSTS,
    ETFS,
    GAP,
    LABELS,
    MAX_PARAMETERS,
    MIN_PARAMETERS,
    REFIT,
    REGIME_INPUTS,
    SEEDS,
    WARMUP,
)
from bayn_research.studies.alpha61.alpha61_run import REGISTRATION  # noqa: E402
from bayn_research.studies.alpha61.alpha61_scoring import selection  # noqa: E402
from bayn_research.studies.alpha61.alpha61_worker import cuda_device, sector_stress  # noqa: E402
from bayn_research.validation.portfolio import OpeningReplay  # noqa: E402


def fake_bars(rng, days, assets):
    open_ = 100 * np.exp(rng.normal(0, 0.01, (days, assets)).cumsum(0))
    close = open_ * np.exp(rng.normal(0, 0.005, (days, assets)))
    return np.stack(
        (
            open_,
            np.maximum(open_, close) + 1,
            np.minimum(open_, close) - 1,
            close,
            rng.integers(10000, 100000, close.shape),
            (open_ + close) / 2,
        ),
        axis=-1,
    )


def test_feature_and_causal_forecast_prefix():
    rng = np.random.default_rng(610)
    n, assets, end = 320, 12, 254
    dates = np.datetime_as_string(np.arange("2018-01-01", "2018-11-17", dtype="datetime64[D]"))
    market = Panel(
        dates,
        fake_bars(rng, n, assets),
        tuple(sorted(ETFS)),
        fake_bars(rng, n, len(ETFS)),
        rng.normal(0, 0.005, (n, 2)),
    )
    data = Inputs(market, rng.normal(size=(n, assets, 6)), rng.normal(0, 0.005, n))
    changed = Inputs(
        replace(
            market,
            stocks=np.concatenate((market.stocks[:end], fake_bars(rng, n - end, assets))),
            etfs=np.concatenate((market.etfs[:end], fake_bars(rng, n - end, len(ETFS)))),
            baseline=np.r_[market.baseline[:end], market.baseline[end:] * -2],
        ),
        np.r_[data.quality[:end], data.quality[end:] * -5],
        np.r_[data.alpha50[:end], data.alpha50[end:] * 10],
    )
    a, b = features(data), features(changed)
    for name in a.__dataclass_fields__:
        first, second = getattr(a, name), getattr(b, name)
        assert first[:end].tobytes() == second[:end].tobytes(), name
        if name != "available":
            assert first[end:].tobytes() != second[end:].tobytes(), name

    # Both dates are evaluated in a single convolution; changing future raw inputs must not
    # move a current score. This is a forward-only, synthetic unit test, not CPU inference evidence.
    rows, start = np.arange(end - 2, end + 2), end - 61
    for arm in range(len(LABELS)):
        model = ConditionalAutoencoder(arm, a.stocks.shape[-1], a.characteristics.shape[-1], a.macro.shape[-1]).eval()
        assert MIN_PARAMETERS <= sum(p.numel() for p in model.parameters()) <= MAX_PARAMETERS

        def predict(model, v):
            with torch.no_grad():
                return model(
                    torch.from_numpy(v.stocks[start : end + 2]),
                    torch.from_numpy(v.characteristics[rows]),
                    torch.from_numpy(v.macro[rows]),
                    torch.from_numpy(v.available[rows]),
                    torch.from_numpy(v.trailing[rows]),
                    torch.from_numpy(rows - start),
                )

        old, new = predict(model, a), predict(model, b)
        torch.testing.assert_close(old[0][:2], new[0][:2], atol=0, rtol=0)
        assert not torch.equal(old[0][2:], new[0][2:])
        if arm == 1:
            assert (old[1] >= 0.75).all() and (old[1] <= 1).all()
            assert model.regime_indices.tolist() == list(REGIME_INPUTS)
            assert "regime_indices" not in model.state_dict()
            unaffected = np.ones(a.macro.shape[1], dtype=bool)
            unaffected[list(REGIME_INPUTS)] = False
            replacement = a.macro.copy()
            replacement[:, unaffected] = 999.0
            _, gross = predict(model, replace(a, macro=replacement))
            torch.testing.assert_close(old[1], gross, atol=0, rtol=0)
            assert model.to("meta").regime_indices.is_meta


def test_roster_and_cutoff_reject_nonregistered_members(tmp_path):
    import json

    assert json.loads(REGISTRATION.read_bytes())["source"]["crypto_observations"] == 0
    days = np.arange(DEV_START, DEV_END, dtype="datetime64[D]")
    dates = np.concatenate((np.datetime_as_string(days[np.is_busday(days)][: SESSIONS - 1]), [DEV_END]))
    # The daily codec rejects both changes before reading OHLCV, so no off-scope tape is involved.
    roster = [*STOCKS, *ETFS]
    for test in ("roster", "cutoff"):
        cases = dates.copy(), roster.copy()
        if test == "roster":
            cases[1][-1] = "UNREGISTERED"
            message = "unexpected equity panel ETF roster"
        else:
            cases[0][-1] = "2024-01-02"
            message = "only admits development sessions"
        path = tmp_path / f"{test}.npz"
        save_npz(
            path,
            equity_dates=cases[0],
            equity_symbols=cases[1],
            stock_mask=np.arange(len(roster)) < len(STOCKS),
            equity_bars=np.array([]),
            baseline=np.array([]),
        )
        with pytest.raises(ValueError, match=message):
            read_panel(path, etf_roster=ETFS)


def test_projection_is_neutral_sector_capped_and_differentiable():
    rng = np.random.default_rng(61)
    days, assets = 41, 40
    active = rng.random((days, assets)) > 0.1
    slopes = rng.normal(size=(2, days, assets))
    basis = exposure_basis(active, *slopes)
    sectors = torch.eye(5, dtype=torch.float64).repeat_interleave(8, dim=0)
    raw = torch.tensor(rng.normal(size=(days, assets)) * 3, requires_grad=True)
    gross = torch.linspace(0.75, 1, days, dtype=raw.dtype)[:, None]
    tr = tranche(raw, gross, torch.from_numpy(basis), torch.from_numpy(active), sectors)
    book = pool_book(tr, torch.from_numpy(basis), torch.from_numpy(active), sectors, gross)
    assert book.abs().sum(-1).max() <= 1 + 1e-12
    assert (book @ sectors).abs().max() <= 0.15 + 1e-12
    assert torch.count_nonzero(book[~active]) == 0
    assert book.sum(-1).abs().max() < 1e-12
    assert np.abs((book.detach().numpy()[None] * slopes).sum(-1)).max() < 1e-12
    book.square().sum().backward()
    assert raw.grad.isfinite().all() and raw.grad.abs().sum() > 0


def test_differentiable_trajectory_matches_real_next_open_and_borrow():
    rng = np.random.default_rng(11)
    days, assets = 42, 4
    sessions = np.arange("2021-01-01", "2021-04-01", dtype="datetime64[D]")
    dates = np.datetime_as_string(sessions[np.is_busday(sessions)][:days])
    bars = fake_bars(rng, days, assets)
    replay = OpeningReplay(dates, bars)
    reviews = np.arange(4) * CADENCE
    targets = rng.normal(size=(4, assets))
    targets -= targets.mean(axis=1, keepdims=True)
    targets /= np.abs(targets).sum(axis=1, keepdims=True)
    aims = np.zeros((days, assets))
    aims[reviews] = targets
    mask = np.isin(np.arange(days), reviews)
    exact = replay.run(aims, (5,), annual_borrow=0.005, long_only=None, rebalance_mask=mask, defer_unquoted=True)
    marks = reviews[:, None] + 1 + np.arange(CADENCE)
    anchor = bars[marks[:, :1], :, 0]
    weight = torch.tensor(targets, requires_grad=True)
    observed, turnover = holding_cost_path(
        weight,
        torch.tensor(bars[marks, :, 3] / anchor),
        torch.tensor(bars[marks[:, -1] + 1, :, 0] / anchor[:, 0]),
        torch.tensor(replay.days[marks]),
    )
    np.testing.assert_allclose(observed.detach().numpy(), exact.returns[0, 1:41], rtol=0, atol=5e-15)
    (observed.log1p().sum() - turnover * 0.001).backward()
    assert weight.grad.isfinite().all() and weight.grad.abs().sum() > 0


def test_refit_excludes_future_labels_and_whole_cpcv_gaps():
    fit = np.ones(1000, dtype=bool)
    fit[60:100] = False
    boundary = WARMUP + 160
    origins = eligible_origins(fit, boundary, np.ones(1555, dtype=bool))
    excluded = set(range(WARMUP + 60, WARMUP + 100))
    assert len(origins)
    assert origins[-1] + LABEL_END < boundary - GAP
    assert all(not excluded.intersection(range(origin - VINTAGE, origin + LABEL_END + 1)) for origin in origins)
    changed = fit.copy()
    changed[boundary - WARMUP :] = False
    assert np.array_equal(origins, eligible_origins(changed, boundary, np.ones(1555, dtype=bool)))


def test_checkpoint_summary_binds_all_seeds_refits_and_canonical_receipt():
    n = 2012
    rows = [
        {
            "refit": t,
            "origin_count": 5,
            "last_label": t - 21,
            "origin_sha256": "a" * 64,
            "seed_checkpoint_sha256": [hash_bytes(str(seed).encode()) for seed in SEEDS],
        }
        for t in range(WARMUP, n, REFIT)
    ]
    checkpoint = {label: rows for label in LABELS}
    sha = hash_bytes(canonical_bytes(checkpoint))
    gpu = {"checkpoints": checkpoint, "checkpoint_sha256": sha, "fold_checkpoint_set_sha256": "b" * 64}
    canonical = {"alpha61": {"checkpoint_sha256": sha}}
    phases = {"checkpoint_sha256": np.asarray(sha)}
    assert verify_checkpoint(gpu, canonical, phases, n) == sha
    bad = {"alpha61": {"checkpoint_sha256": "0" * 64}}
    with pytest.raises(ValueError, match="does not bind"):
        verify_checkpoint(gpu, bad, phases, n)
    rows[0]["last_label"] += 1
    wrong = hash_bytes(canonical_bytes(checkpoint))
    with pytest.raises(ValueError, match="non-mature label"):
        verify_checkpoint(
            gpu | {"checkpoint_sha256": wrong},
            {"alpha61": {"checkpoint_sha256": wrong}},
            {"checkpoint_sha256": np.asarray(wrong)},
            n,
        )


def test_no_cpu_or_synthetic_selection(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="requires live NVIDIA CUDA"):
        cuda_device()
    rng = np.random.default_rng(61)
    benchmark = rng.normal(0, 0.005, 250)
    alpha = rng.normal(0.001, 0.004, len(benchmark))
    base = np.column_stack((np.zeros_like(benchmark), benchmark))
    full = np.stack([np.tile(row, (5, 1)) for row in (benchmark + 0.003, alpha, alpha + 0.001)])
    flags = [[{"bitwise_equal_prefix": True}], [{"bitwise_equal_prefix": True}], [{"bitwise_equal_prefix": False}]]
    chosen, qualified, observed = selection(full, base, flags)
    assert (chosen, qualified) == (1, True)
    assert abs(observed[LABELS[0]]["rho_MacroV3"]) > 0.20


def test_exclusion_replays_every_sector_at_both_registered_costs():
    rng = np.random.default_rng(612)
    dates = np.datetime_as_string(np.arange("2019-01-01", "2019-03-01", dtype="datetime64[D]"))
    tape = OpeningReplay(dates, fake_bars(rng, len(dates), len(STOCKS)))
    raw = rng.normal(size=(len(dates), len(STOCKS)))
    raw -= raw.mean(axis=1, keepdims=True)
    weights = raw / np.abs(raw).sum(axis=1, keepdims=True)
    base = rng.normal(0, 0.005, (len(dates), 2))
    scores = sector_stress(tape, weights, np.arange(len(dates)) % CADENCE == 0, base)
    assert len(scores) == 11
    assert all(tuple(score["cost_surface"]) == ("5", "10") for score in scores.values())


def test_device_schedule_preserves_seeded_expanding_origins_and_ema():
    finite = np.arange(156, 166)
    draws, rates, ema = plan(finite, 30, SEEDS[0])
    assert all(np.array_equal(np.sort(batch), finite) for batch in np.split(draws, 3))
    assert np.array_equal(plan(finite, 30, SEEDS[0])[0], draws)
    assert not np.array_equal(plan(finite, 30, SEEDS[1])[0], draws)
    assert rates[0] < rates[2] == rates[3] and rates[-1] < rates[3]
    assert ema[0] == 1 and (np.diff(ema) < 0).all()


@pytest.mark.parametrize("dilation", (1, 2, 3))
def test_frozen_convolution_matches_causal_training_operator(dilation):
    model = CausalConv(8, 16, 7, dilation=dilation).double()
    x = torch.randn((4, 8, 35), dtype=torch.float64)
    with torch.no_grad():
        direct = model(x)
        frozen = model.eval()(x)
        torch.testing.assert_close(frozen, direct, rtol=0, atol=1e-14)
        x[..., -6:] *= -10
        changed = model(x)
        torch.testing.assert_close(changed[..., :-6], frozen[..., :-6], rtol=0, atol=0)
        assert not torch.equal(changed[..., -6:], frozen[..., -6:])


def test_read_phases_requires_measured_daily_turnover(tmp_path):
    n = 2012
    dates = np.datetime_as_string(np.datetime64("2018-01-01", "D") + np.arange(n))
    panel = Panel(dates, np.zeros((n, 2, 6)), ("SPY",), np.zeros((n, 1, 6)), np.zeros((n, 2)))
    eval_dates = dates[WARMUP:]
    rows = [
        {
            "refit": t,
            "origin_count": 5,
            "last_label": t - 21,
            "origin_sha256": "a" * 64,
            "seed_checkpoint_sha256": [hash_bytes(str(seed).encode()) for seed in SEEDS],
        }
        for t in range(WARMUP, n, REFIT)
    ]
    checkpoint = {label: rows for label in LABELS}
    digest = hash_bytes(canonical_bytes(checkpoint))
    gpu = {
        "selected": LABELS[0],
        "checkpoints": checkpoint,
        "checkpoint_sha256": digest,
        "fold_checkpoint_set_sha256": "b" * 64,
    }
    canonical = {"alpha61": {"checkpoint_sha256": digest}}
    pooled = np.full((len(LABELS), len(COSTS), len(eval_dates)), 0.001, dtype=np.float32)
    selected_paths = np.full((CADENCE, len(eval_dates)), 0.001, dtype=np.float32)
    turnover = np.full((len(LABELS), len(COSTS)), 3.5, dtype=np.float32)
    train = np.zeros((2, 20, len(LABELS)), dtype=np.float32)
    test = np.zeros((2, 20, len(LABELS)), dtype=np.float32)
    fills = np.ones((20, len(LABELS), 2), dtype=np.int16)
    base = {
        "pooled": pooled,
        "selected_phases_5bp": selected_paths,
        "turnover": turnover,
        "fold_train": train,
        "fold_test": test,
        "fold_min_fills": fills,
        "dates": eval_dates,
        "labels": np.asarray(LABELS),
        "costs": np.asarray(COSTS),
        "checkpoint_sha256": np.asarray(digest),
    }

    legacy = tmp_path / "legacy.npz"
    np.savez(legacy, **base)
    with pytest.raises(ValueError, match="daily_turnover"):
        read_phases(legacy, panel, gpu, canonical)

    daily = np.full((len(LABELS), len(eval_dates)), 0.02, dtype=np.float32)
    turnover[:, COSTS.index(0)] = daily.mean(axis=1) * 252
    with_daily = tmp_path / "with_daily.npz"
    np.savez(with_daily, **base, daily_turnover=daily)
    _, _, _, parsed_daily, *_ = read_phases(with_daily, panel, gpu, canonical)
    assert parsed_daily is not None
    assert parsed_daily.shape == (len(LABELS), len(eval_dates))
    assert np.allclose(parsed_daily, 0.02)

    bad_daily = tmp_path / "bad_daily.npz"
    np.savez(bad_daily, **base, daily_turnover=-daily)
    with pytest.raises(ValueError, match="daily_turnover"):
        read_phases(bad_daily, panel, gpu, canonical)
    np.savez(bad_daily, **base, daily_turnover=daily * 2)
    with pytest.raises(ValueError, match="daily_turnover"):
        read_phases(bad_daily, panel, gpu, canonical)
