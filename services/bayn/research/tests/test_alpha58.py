import asyncio
import json
import zipfile
from pathlib import Path

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import SESSIONS, STOCKS
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY_INDEX
from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration
from bayn_research.experiments.alpha58_protocol import (
    AUDIT_LIMITS,
    RESULT_LIMIT_BYTES,
    read_returns,
    registration,
    write_phases,
)
from bayn_research.experiments.run_alpha42 import allocate, eligible_specs
from bayn_research.experiments.run_alpha58 import ALPHA58
from bayn_research.models.alpha42_features import CADENCE, FEATURE_START, WARMUP, features, lag, leave_one_out, loadings
from bayn_research.playground.colab_runner import ColabFailure

torch = pytest.importorskip("torch")


def test_registration_keeps_the_alpha50_fit_and_evaluation():
    spec = json.loads(ALPHA58.registration_path.read_bytes())
    old = alpha50_registration()
    assert spec == registration()
    assert spec["primary"] == "res_tug_xbrl:K4"
    assert spec["arms"] == old["arms"] and len(set(spec["arms"])) == 12
    assert spec["cpcv"] == old["cpcv"] and spec["gates"] == old["gates"]
    assert spec["bootstrap"] == old["bootstrap"]
    assert spec["training"]["hidden_width"] == 12
    assert spec["training"]["seeds"] == [42, 217, 441, 809, 1301]
    assert spec["training"]["experts"] == old["training"]["experts"]
    assert spec["source"]["crypto"] == spec["source"]["sealed_looks"] == 0
    assert len(set(spec["source"]["allowed_us_etfs"])) == 23
    assert spec["authority_state"] == "OBSERVE"


def test_colab_ladder_retries_premium_tiers_and_closes_both_owned_resources():
    order = [
        ("H100", "STANDARD"),
        ("G4", "STANDARD"),
        ("A100", "HIGHMEM"),
        ("A100", "STANDARD"),
        ("L4", "STANDARD"),
        ("T4", "HIGHMEM"),
        ("T4", "STANDARD"),
    ]
    specs = [{"accelerator": gpu, "shape": f"SHAPE_{shape}", "variant": "VARIANT_GPU"} for gpu, shape in order]
    cpu = {"accelerator": "NONE", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_CPU"}
    inventory = {"runtimeSpecs": [{"eligible": True, "key": v} for v in (cpu, *reversed(specs))]}
    assert eligible_specs(inventory) == specs
    assert ALPHA58.rank_all_gpu_specs and ALPHA58.max_wait_seconds == 3600
    active, delays, creates, deletes = [], [], [], []

    async def call(name, args):
        match name:
            case "list_runtimes":
                return {"runtimes": [{"name": v} for v in active]}
            case "list_runtime_specs":
                return inventory
            case "create_runtime":
                creates.append(args["runtime"]["runtimeSpec"])
                if len(creates) <= 4:
                    raise ColabFailure("colab_runtime_limit_reached")
                if len(creates) == 5:
                    raise ColabFailure("FAILED_PRECONDITION")
                active.append("runtimes/" + args["runtimeId"])
                return {"name": active[0]}
            case "create_session":
                return {"name": active[0] + "/sessions/bayn"}
            case "delete_session" | "delete_runtime":
                deletes.append((name, args["name"]))
                assert args["name"].startswith(active[0])
                if name == "delete_runtime":
                    active.clear()
                return {}
            case _:
                raise AssertionError(name)

    async def sleep(seconds):
        delays.append(seconds)

    async def workload(_):
        return {"completed": True}

    receipt = asyncio.run(
        allocate(
            workload,
            call,
            sleep=sleep,
            courtesy_seconds=ALPHA58.slot_wait_seconds,
            max_wait_seconds=ALPHA58.max_wait_seconds,
        )
    )
    assert delays.count(75) == 4
    assert creates == [specs[0]] * 5 + [specs[1]]
    assert receipt["runtime_spec"] == specs[1]
    assert receipt["runtimes_after_cleanup"] == active == []
    assert [name for name, _ in deletes] == ["delete_session", "delete_runtime"]


def test_paired_beta_includes_review_close_and_excludes_older_and_missing_pairs():
    from bayn_research.models.alpha58_macro_orthogonal import trailing_macro_beta

    t = FEATURE_START
    macro = 0.02 * np.sin(np.arange(t + 3))
    r = np.repeat((0.003 + 1.75 * macro)[:, None], 4, axis=1)
    available = np.ones_like(r, dtype=bool)
    r[t - 126, :] = 100
    r[t - 125 : t - 62, 1] = np.nan  # Exactly 63 finite pairs.
    r[t - 125 : t - 61, 2] = np.nan  # Only 62 finite pairs.
    available[t, 3] = False
    r[t, :2] += 0.02
    beta = trailing_macro_beta(r, macro, available)
    for index, first in enumerate((t - 125, t - 62)):
        m = macro[first : t + 1]
        covariance = np.cov(m, r[first : t + 1, index], bias=True)[0, 1]
        assert beta[t, index] == pytest.approx(covariance / (m.var() + 1e-12), abs=1e-14)
    assert (beta[:t] == 0).all() and (beta[t, 2:] == 0).all()
    missing = macro.copy()
    missing[t - 62] = np.nan
    assert trailing_macro_beta(r, missing, available)[t, 1] == 0
    assert (trailing_macro_beta(r, np.full_like(macro, 0.02), available) == 0).all()


def risk_probe():
    x = torch.arange(48, dtype=torch.float64)
    sectors = torch.eye(6, dtype=x.dtype).repeat_interleave(8, dim=0)
    available = (x != 7)[None]
    spy, macro = (1 + 0.3 * x.cos())[None], (0.7 + (x / 2).sin())[None]
    history = (0.004 * torch.sin(x + x[:, None] / 5))[None]
    diagonal = (0.01 + 0.0002 * x)[None]
    sector_tilt = sectors @ x.new_tensor([20, 5, 2, -18, -6, -3])
    raw = torch.stack((x.sin() + sector_tilt, x.sin() + 220 * (x == 47)))[None]
    return available, spy, macro, history, diagonal, sectors, raw


def test_size_repairs_concentration_and_sectors_with_three_exact_equalities():
    from bayn_research.models.alpha58_macro_orthogonal import MacroOrthogonalRisk, factor_basis

    eligible, spy, macro, history, diagonal, sectors, raw = risk_probe()
    risk = MacroOrthogonalRisk(eligible, spy, macro, history, diagonal, sectors)
    torch.testing.assert_close(risk.basis @ risk.basis.mT, torch.eye(3, dtype=spy.dtype)[None], atol=1e-14, rtol=0)
    redundant = factor_basis(eligible, spy, spy * 3 - 2)
    assert torch.count_nonzero(redundant[:, 2]) == 0
    w = risk.size(raw)
    assert (w.abs().sum(dim=-1) > 0.99).all() and (w.abs().sum(dim=-1) <= 1).all()
    audit = risk.audit(w)
    assert audit["max_sector_net"] <= 0.15
    assert audit["max_diagonal_share"] <= 0.10
    assert audit["max_unavailable_weight"] == 0
    assert max(audit[k] for k in ("max_dollar_error", "max_beta_error", "max_macro_beta_error")) <= 1e-10


def test_invalid_book_fails_closed_but_missing_filing_is_neutral():
    from bayn_research.models.alpha58_macro_orthogonal import MacroOrthogonalRisk, targets

    eligible, spy, macro, history, diagonal, sectors, raw = risk_probe()
    risk = MacroOrthogonalRisk(eligible, spy, macro, history, diagonal, sectors)
    raw[0, 0, 0] = torch.nan
    w = risk.size(raw)
    assert not w[0, 0].any() and w[0, 1].any()
    raw[0, 1, 7] = torch.nan  # Ineligible asset must not affect the row.
    assert torch.equal(w, risk.size(raw))
    macro[0, 0] = torch.nan
    assert not MacroOrthogonalRisk(eligible, spy, macro, history, diagonal, sectors).size(raw).any()
    price = torch.randn((1, 2, 5, eligible.shape[-1]), generator=torch.Generator().manual_seed(58), dtype=spy.dtype)
    quality = torch.zeros_like(spy)
    quality[0, 0] = torch.nan
    assert targets(price, quality, risk)[0, PRIMARY_INDEX].any()
    price[0, 0, 0, 0] = torch.nan
    assert not targets(price, quality, risk).any()


def test_future_price_spy_macro_and_filing_inputs_leave_targets_and_beta_bitwise_identical():
    from bayn_research.data.alpha44 import Panel
    from bayn_research.experiments.alpha49_worker import price_shock
    from bayn_research.experiments.alpha58_worker import macro_shock
    from bayn_research.models.alpha44_book import sector_matrix
    from bayn_research.models.alpha58_macro_orthogonal import macro_risk, targets

    rng = np.random.default_rng(58)
    n, a, cut = WARMUP + 45, len(STOCKS), WARMUP + 31

    def bars(close):
        return np.stack((close * 0.997, close * 1.03, close * 0.97, close, np.full_like(close, 1e6), close), axis=-1)

    stocks, spy = (bars(100 * np.exp(np.cumsum(rng.normal(0, 0.012, size=shape), axis=0))) for shape in ((n, a), n))
    baseline = rng.normal(0, 0.008, size=(n, 2))
    filings = rng.normal(size=(n, a))
    panel = Panel(np.arange(n), stocks, spy, spy, baseline, filings, filings)
    price = rng.normal(size=(n - WARMUP, 2, 5, a))
    changed_filings = filings.copy()
    changed_filings[cut + 2 :] *= -1

    def assess(p, quality):
        close, market = np.log(p.stocks[..., 3]), np.log(p.spy[:, 3, None])
        close_return = close - lag(close)
        _, beta = loadings(close_return, market - lag(market), leave_one_out(close_return))
        model = features(p.stocks, p.spy[:, None], ("SPY",), include_macro=False)
        risk = macro_risk(
            p,
            model.available,
            torch.from_numpy(beta[WARMUP:]),
            torch.tensor(model.risk_history[WARMUP:]),
            torch.from_numpy(model.diagonal_vol[WARMUP:]),
            sector_matrix("cpu"),
        )
        daily = targets(torch.from_numpy(price), torch.from_numpy(quality[WARMUP:]), risk)
        assert not (daily[:, PRIMARY_INDEX] == 0).all()
        return risk.macro.numpy(), daily.numpy()

    beta, daily = assess(panel, filings)
    for changed, quality, lag_sessions in (
        (price_shock(panel, cut), filings, 0),
        (macro_shock(panel, cut), filings, 0),
        (panel, changed_filings, 2),
    ):
        other_beta, other_daily = assess(changed, quality)
        end = cut - WARMUP + lag_sessions
        assert beta[:end].tobytes() == other_beta[:end].tobytes()
        assert daily[:end].tobytes() == other_daily[:end].tobytes()
        assert daily[end:].tobytes() != other_daily[end:].tobytes()


def test_compact_archive_retains_exact_paths_under_the_transport_cap(tmp_path: Path):
    from bayn_research.experiments.alpha58_worker import compact_review_paths

    n, a, fees = SESSIONS - WARMUP, len(LABELS), len(COSTS)
    rng = np.random.default_rng(58)
    full = rng.normal(0.0004, 0.012, size=(a, CADENCE, fees, n))
    pooled = full.mean(axis=1)
    arrays = compact_review_paths(full, pooled)
    for key in ("phase_full_sharpe", "phase_full_turnover"):
        arrays[key] = rng.normal(size=(a, CADENCE, fees))
    for split in range(20):
        for mode in ("train", "test"):
            arrays[f"fold_{split}_{mode}"] = rng.normal(size=(a, CADENCE, 2))
            arrays[f"fold_{split}_{mode}_fills"] = rng.integers(65, 130, size=(a, CADENCE, 2), dtype=np.int16)
    write_phases(tmp_path / "phases.npz", np.arange(n), arrays)
    with zipfile.ZipFile(tmp_path / "result.zip", "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.write(tmp_path / "phases.npz", "phases.npz")
    assert (tmp_path / "result.zip").stat().st_size < RESULT_LIMIT_BYTES - 65_000
    with (
        zipfile.ZipFile(tmp_path / "result.zip") as result,
        result.open("phases.npz") as source,
        np.load(source) as data,
    ):
        family, primary, zero = read_returns(data)
        assert family.tobytes() == pooled[:, COSTS.index(0)].tobytes()
        assert primary.tobytes() == pooled[PRIMARY_INDEX].tobytes()
        assert zero.tobytes() == full[PRIMARY_INDEX, 0].tobytes()
        assert data["fold_19_test"].shape == (a, CADENCE, 2)


def test_worker_rejects_cpu_before_decoding_inputs(tmp_path, monkeypatch):
    from bayn_research.experiments.alpha58_worker import run

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm fallback"):
        run(tmp_path, {})


def test_risk_limits_do_not_relax_alpha55():
    assert AUDIT_LIMITS["max_diagonal_share"] == 0.10
    assert AUDIT_LIMITS["max_sector_net"] == 0.15
