"""Consume the single authorized ALPHA-58 look on Galactic. Publish aggregates only."""

import argparse
import json
import math
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import torch

from bayn_research.data.alpha34_equities import SESSIONS, STOCKS
from bayn_research.experiments.alpha33_publish import put_verified, upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import DISCOVERY, bun, shadow_input
from bayn_research.experiments.alpha44_formal import run_shadow
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha49_protocol import EXPERTS, MAX_CORRELATION, MIN_SHARPE, PHASES
from bayn_research.experiments.alpha50_protocol import DEPTHS, LABELS, PRIMARY, PRIMARY_INDEX
from bayn_research.experiments.alpha54_formal import read_object
from bayn_research.models.alpha42_cuda import FrozenPolicyBank
from bayn_research.models.alpha42_features import BORROW, CADENCE, EMBARGO, PURGE, REFIT_EVERY, WARMUP, features
from bayn_research.models.alpha44_book import pillar, sector_matrix
from bayn_research.models.alpha58_macro_orthogonal import MacroOrthogonalRisk, macro_beta, targets
from bayn_research.playground.dev_pack import ROOT, sha256_file
from bayn_research.studies.alpha58.inputs import (
    FIRST,
    HOLDOUT_SESSIONS,
    INDEX,
    LAST,
    PREFIX,
    load_market,
    load_quality,
    stage_frozen_release,
    verify_development_prefix,
)
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

FEES = (*COSTS, 25)
FEE5 = FEES.index(5)
PRIOR_LOCK_KEY = f"{PREFIX}/{FIRST}--{LAST}.sealed-lock.json"
PRIOR_LOCK_SHA256 = "84cc1351540dc95456cf40de3c6709fbd865776bff14c203d70d75b9a938720f"
PRIOR_SUMMARY_SHA256 = "b13a8e8e95b29a0991a93a3937e635834991f52899cc026bae008cfde18cf04a"
LOCK_KEY = f"{PREFIX}/{FIRST}--{LAST}.sealed-lock-v2.json"
PROSPECTIVE_REJECTION = "Retrospective-only inputs cannot use prospective evidence"
GALACTIC = "http://rook-ceph-rgw-objectstore.rook-ceph.svc:80"


def run_exporter(*args):
    subprocess.run(
        ["bun", "--no-install", "research/scripts/alpha14-inputs.ts", *map(str, args)],
        cwd=ROOT.parent,
        check=True,
    )


def verify_prior_attempt(checkpoint_sha256: str) -> None:
    lock = json.loads(read_object(PRIOR_LOCK_KEY, PRIOR_LOCK_SHA256, 4096))
    summary = json.loads(
        read_object(f"{PREFIX}/{PRIOR_SUMMARY_SHA256}.sealed-attempt-summary.json", PRIOR_SUMMARY_SHA256, 65_536)
    )["sealed_holdout"]
    if (
        lock["first"] != FIRST
        or lock["last"] != LAST
        or lock["development_index_sha256"] != INDEX
        or lock["checkpoint_sha256"] != checkpoint_sha256
        or lock["looks_consumed"] != 1
        or summary["lock_sha256"] != PRIOR_LOCK_SHA256
        or summary["status"] != "opened_incomplete"
        or summary["scored_sessions"] != 0
    ):
        raise ValueError("ALPHA-58 attempt 2 requires the original pre-read failure")


@torch.no_grad()
def frozen_targets(bank, bars, baseline, quality):
    first_close = SESSIONS - 1
    start = first_close - (DEPTHS[-1] - 1) * CADENCE
    final_refit = WARMUP + (first_close - WARMUP) // REFIT_EVERY * REFIT_EVERY
    if start < final_refit:
        raise ValueError("K4 history would use weights before their final development refit")
    stocks, spy = bars[:, :-2], bars[:, -2:-1]
    data = features(stocks, spy, ("SPY",), include_macro=False, basis_dtype=np.float64)
    macro = macro_beta(stocks[..., 3], baseline[:, 1], data.available)
    available = torch.as_tensor(data.available[start:])
    risk = MacroOrthogonalRisk(
        available,
        torch.as_tensor(data.spy_beta[start:]),
        torch.as_tensor(macro[start:]),
        torch.as_tensor(np.ascontiguousarray(data.risk_history[start:])),
        torch.as_tensor(data.diagonal_vol[start:]),
        sector_matrix(torch.device("cpu")),
    )
    price = bank(torch.as_tensor(data.stocks[start:]), torch.as_tensor(data.macro[start:]), available)
    quality = pillar(torch.as_tensor(quality[start:]).transpose(1, 2), available, 2)
    daily = targets(price.double().unflatten(1, (len(EXPERTS), -1)), quality, risk)
    # Only the last development close can place an order into the sealed replay.
    return daily[first_close - start :].numpy(), risk.audit(daily)


def replay_grid(dates, stocks, daily):
    """Start each native phase in cash with the last development close as its first signal."""
    replay = OpeningReplay(dates, stocks)
    offsets = (np.arange(len(dates)) + SESSIONS - 1 - WARMUP) % CADENCE
    shape = (len(LABELS), len(PHASES), len(FEES), len(dates) - 1)
    returns, turnover = np.empty(shape), np.empty(shape)
    stale = np.empty(shape[:-1], dtype=np.int64)
    for i in range(len(LABELS)):
        for phase in PHASES:
            path = replay.run(
                daily[:, i],
                FEES,
                annual_borrow=BORROW,
                long_only=None,
                rebalance_mask=offsets == phase,
                defer_unquoted=True,
            )
            returns[i, phase], turnover[i, phase] = path.returns[:, 1:], path.turnover[:, 1:]
            stale[i, phase] = path.stale_holding_days[:, 1:].sum(axis=1)
    return returns, turnover, stale


def summarize_costs(dates, returns, turnover):
    years = np.unique(dates.astype("U4"))
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    output = {}
    for i, bp in enumerate(FEES):
        path = returns[i]
        year_growth = {year: float(np.expm1(np.log1p(path[np.char.startswith(dates, year)]).sum())) for year in years}
        positive_splits = sum(bool(np.log1p(path[split.test_indices]).sum() > 0) for split in splits)
        output[f"{bp}bp"] = performance(path, 252) | {
            "annualized_volatility": float(path.std(ddof=1) * math.sqrt(252)),
            "annualized_turnover": float(252 * turnover[i].mean()),
            "positive_calendar_years": sum(value > 0 for value in year_growth.values()),
            "calendar_years": len(years),
            "calendar_year_returns": year_growth,
            "positive_test_splits": positive_splits,
            "test_splits": len(splits),
        }
    return output


def shadow(directory, dates, baseline, carry, primary):
    control, treatment = (
        run_shadow(directory, name, shadow_input(dates, baseline, carry, extra, experiment="ALPHA-58"))
        for name, extra in (("control", None), ("treatment", primary))
    )
    base, added = (int(path[-1]["closingWealthMicros"]) for path in (control, treatment))
    lift = math.log(added / base)
    return {
        "control_terminal_wealth_micros": str(base),
        "treatment_terminal_wealth_micros": str(added),
        "marginal_log_growth": lift,
        "annualized_marginal_log_growth_bp": lift * 252 / len(dates) * 10_000,
        "candidate_allocated_sessions": sum(int(row["openingPlan"]["experimentWeightMicros"]) > 0 for row in treatment),
    }


def discovery(directory, registration, dates, baseline, returns, turnover):
    path = directory / "holdout-discovery.input.json"
    registry = directory / "registry.json"
    gross, traded, reference = returns[:, 0], turnover[:, 0], baseline.mean(axis=1)
    payload = registration | {
        "candidateReturns": gross[PRIMARY_INDEX].tolist(),
        "familyReturnMatrix": gross.tolist(),
        "candidateDailyTurnover": traded[PRIMARY_INDEX].tolist(),
        "familyDailyTurnoverMatrix": traded.tolist(),
        "incumbentSleeveReturns": baseline.T.tolist(),
        "incumbentPortfolioReturns": reference.tolist(),
    }
    write_json(path, payload)
    result = json.loads(bun(DISCOVERY, path, "--registry", registry))
    log_growth = result["logGrowth"]
    if (
        log_growth["turnoverWeightedCosts"] is not True
        or result["grantsLiveCapitalAuthority"] is not False
        or not math.isclose(log_growth["annualizedTurnover"], float(252 * traded[PRIMARY_INDEX].mean()), rel_tol=1e-12)
    ):
        raise ValueError("holdout capacity diagnostic did not use observed turnover or granted authority")

    # The birth record is immutable. Exercise the actual CLI rejection, not a backdated e-test.
    birth = registration["manifest"]["bornAt"]
    if dates[-1] >= birth[:10]:
        raise ValueError("unexpected ALPHA-58 prospective calendar")
    write_json(
        path,
        payload
        | {
            "prospectiveDates": dates.tolist(),
            "prospectiveReturnDiffsMicros": [
                str(round(float(value) * 1_000_000)) for value in returns[PRIMARY_INDEX, FEE5] - reference
            ],
        },
    )
    rejected = subprocess.run(
        ["bun", "--no-install", DISCOVERY, str(path), "--registry", str(registry)],
        cwd=ROOT.parent,
        capture_output=True,
        check=False,
    )
    if rejected.returncode != 1 or PROSPECTIVE_REJECTION not in (rejected.stdout + rejected.stderr).decode():
        raise ValueError(f"unexpected retrospective cohort outcome: CLI exited {rejected.returncode}")
    return result, {
        "status": "ineligible",
        "candidate_born_at": birth,
        "selector_e_value": None,
        "e_bh_promoted": False,
        "cli_exit_code": rejected.returncode,
        "cli_rejection": PROSPECTIVE_REJECTION,
    }


def score(directory, binding, bank, registration):
    export = directory / "sealed-market.json.gz"
    try:
        run_exporter("alpha58-holdout", export)
        dates, bars, baseline = load_market(export)
    finally:
        export.unlink(missing_ok=True)
    quality = load_quality(dates, directory / "dev-facts", binding["facts_sha256"])
    verify_development_prefix(directory, dates, bars, baseline, quality, binding["panel_sha256"])
    daily, audit = frozen_targets(bank, bars, baseline, quality)
    native, traded, stale = replay_grid(dates[SESSIONS - 1 :], bars[SESSIONS - 1 :, :-2], daily)
    if not (np.isfinite(native) & (native > -1)).all() or not (np.isfinite(traded) & (traded >= 0)).all():
        raise ValueError("invalid native holdout return or traded NAV")
    dates, baseline = dates[SESSIONS:], baseline[SESSIONS:]
    pooled, turnover = native.mean(axis=1), traded.mean(axis=1)
    surfaces = {
        label: summarize_costs(dates, returns, turn)
        for label, returns, turn in zip(LABELS, pooled, turnover, strict=True)
    }
    primary = pooled[PRIMARY_INDEX, FEE5]
    correlations = [float(np.corrcoef(primary, r)[0, 1]) if primary.std() and r.std() else None for r in baseline.T]
    shy = bars[SESSIONS - 1 :, -1, 3]
    lift = shadow(directory, dates, baseline, shy[1:] / shy[:-1] - 1, primary)
    recursive, prospective = discovery(directory, registration, dates, baseline, pooled, turnover)
    gates = {
        f"sharpe_{bp}bp": (sharpe := surfaces[PRIMARY][f"{bp}bp"]["sharpe"]) is not None and sharpe >= floor
        for bp, floor in zip((5, 10), MIN_SHARPE, strict=True)
    } | {
        "orthogonality": all(r is not None and abs(r) < MAX_CORRELATION for r in correlations),
        "positive_shadow_log_growth": lift["marginal_log_growth"] > 0,
        "capacity": recursive["gates"]["capacityPassed"],
        "target_constraints": True,  # The frozen projection audit raises on any violation.
        "all_phases_executable": bool((traded > 0).any(axis=-1).all() and (native.std(axis=-1, ddof=1) > 0).all()),
        "prospective_e_bh": prospective["e_bh_promoted"],
    }
    missing_mmc = ~np.isfinite(bars[SESSIONS:, STOCKS.index("MMC"), 0])
    return {
        "verdict": "PROMOTED" if all(gates.values()) else "NO_PROMOTION",
        "gates": gates,
        "development_prefix": {
            "bitwise_equal": True,
            "sessions": SESSIONS,
            "issuer_fact_digests_verified": len(STOCKS),
        },
        "replay_grid": {"arms": len(LABELS), "native_phases": len(PHASES), "fees_bp": FEES, "sessions": len(dates)},
        "holdout_cost_surface": surfaces[PRIMARY],
        "ablation_cost_surfaces": surfaces,
        "corr_vs_b0": correlations[0],
        "corr_vs_macro_v3": correlations[1],
        "shadow": lift,
        "retrospective_capacity_diagnostic": recursive
        | {key: registration["manifest"][key] for key in ("targetAumUsd", "referenceAdvUsd")},
        "prospective": prospective,
        "constraints": audit,
        "native_phase_fills_5bp": dict(zip(LABELS, (traded[:, :, FEE5] > 0).sum(axis=-1).tolist(), strict=True)),
        "native_phase_stale_sessions_5bp": dict(zip(LABELS, stale[:, :, FEE5].tolist(), strict=True)),
        "mmc_unavailable_sessions": int(missing_mmc.sum()),
    }


def run(output: Path) -> dict:
    if (
        os.environ.get("AGENTS_ARTIFACTS_ENDPOINT") != GALACTIC
        or not os.environ.get("AGENT_RUN_UID")
        or not Path("/var/run/secrets/kubernetes.io/serviceaccount/namespace").is_file()
        or os.environ.get("COLAB_RELEASE_TAG")
    ):
        raise ValueError("ALPHA-58 sealed scoring is restricted to a Galactic AgentRun")
    if output.exists() or not output.parent.is_dir():
        raise ValueError("supply a new summary path in an existing directory")
    torch.set_num_threads(2)
    torch.use_deterministic_algorithms(True)
    with TemporaryDirectory(prefix="alpha58-sealed-") as workspace:
        directory = Path(workspace)
        index, binding, registration = stage_frozen_release(directory)
        digest = index["checkpoint.npz"]["sha256"]
        bank = FrozenPolicyBank(directory / "checkpoint.npz", digest, torch.device("cpu"), arms=EXPERTS)
        verify_prior_attempt(digest)
        run_exporter("alpha58-preflight")
        look = {
            "attempt": 2,
            "looks_consumed": 1,
            "prior_incomplete_lock_sha256": PRIOR_LOCK_SHA256,
            "prior_sessions_scored": 0,
            "first": FIRST,
            "last": LAST,
            "development_index_sha256": INDEX,
            "checkpoint_sha256": digest,
            "run_uid": os.environ["AGENT_RUN_UID"],
        }
        # No read of the sealed export or filings precedes the durable exclusive claim.
        lock = put_verified(json.dumps(look, sort_keys=True).encode(), LOCK_KEY, "application/json")
        result = score(directory, binding, bank, registration)
    summary = {
        "schema": "bayn.research.alpha58.sealed.v2",
        "sealed_holdout": look
        | {
            "status": "scored",
            "sessions": HOLDOUT_SESSIONS,
            "lock_sha256": lock["sha256"],
            "temporary_workspace_deleted": True,
        },
        "primary": PRIMARY,
        "compute": {"location": "Galactic", "device": "cpu", "torch": str(torch.__version__), "fit_steps": 0},
        "development_panel_sha256": binding["panel_sha256"],
        "scorer_sha256": sha256_file(Path(__file__)),
        "input_loader_sha256": sha256_file(Path(__file__).with_name("inputs.py")),
        "exporter_sha256": sha256_file(ROOT / "scripts" / "alpha14-inputs.ts"),
        **result,
    }
    raw = (json.dumps(summary, indent=2, sort_keys=True, allow_nan=False) + "\n").encode()
    with output.open("xb") as stream:
        stream.write(raw)
    return upload(raw, PREFIX, "sealed-summary.json", "application/json")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("summary", type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    print(json.dumps(run(args.summary)))


if __name__ == "__main__":
    main()
