"""Send the matched ALPHA-36 development returns to both Bayn formal runners."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
from datetime import datetime, timedelta
from decimal import Decimal, localcontext
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import torch

from bayn_research.experiments.alpha36_gpu import COSTS, DRAWS, START_SEEDS, read_panel
from bayn_research.experiments.alpha36_pca import (
    GRID,
    PCA_WINDOW,
    PRIMARY,
    SECTORS,
    SESSIONS,
    SYMBOLS,
    check_calendar,
    ou_forecast,
    risk_inputs,
    solve_paths,
)
from bayn_research.experiments.layout import (
    EXPERIMENTS_DIR,
    archived_repo_path,
    archived_revision,
    committed_study_bytes,
)
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.experiments.run_alpha36 import PREREGISTRATION, SOURCES
from bayn_research.playground.dev_pack import ROOT, sha256_file
from bayn_research.validation.cpcv import compute_pbo
from bayn_research.validation.portfolio import OpeningReplay, performance

REGISTRY = EXPERIMENTS_DIR / "studies/alpha36/cohort.json"
IDS = ("B0", "Macro V3", "ALPHA-36")
ADMISSION = PCA_WINDOW + 1 + 43
MICROS = 1_000_000


def _write(path: Path, payload: dict) -> None:
    path.write_text(canonical_json_dumps(payload) + "\n", encoding="utf-8")


def _cli(name: str, *args: Path | str) -> bytes:
    return subprocess.check_output(["bun", "--no-install", str(ROOT.parent / "tools" / name), *map(str, args)])


def _bound_source(commit: str) -> str:
    files = (
        PREREGISTRATION,
        REGISTRY,
        ROOT / "scripts/alpha36-strategy.py",
        *(ROOT / "src/bayn_research" / x for x in SOURCES),
    )
    values = {}
    archive_commit = archived_revision()
    for path in files:
        revision = archive_commit if path in (PREREGISTRATION, REGISTRY) else commit
        digest = sha256_file(path)
        if hashlib.sha256(committed_study_bytes(revision, path, cwd=ROOT)).hexdigest() != digest:
            raise ValueError(f"source or registration changed after canonical replay: {path}")
        values[archived_repo_path(path).relative_to(ROOT.relative_to(ROOT.parents[2])).as_posix()] = digest
    return hashlib.sha256(canonical_json_dumps(values).encode()).hexdigest()


def _shadow_input(dates: np.ndarray, streams: np.ndarray, *, admitted: bool) -> dict:
    check_calendar(dates, full=True)
    if streams.shape != (len(dates), 3) or not np.isfinite(streams).all() or (streams <= -1).any():
        raise ValueError("shadow requires three finite, aligned development return streams")
    rounded = np.rint(streams * MICROS).astype(np.int64)
    baseline = np.rint(streams[:, :2].mean(1) * MICROS).astype(np.int64)
    config = {
        "initialWealthMicros": "100000000000",
        "initialPeakMicros": "100000000000",
        "maxDrawdownMicros": "150000",
        "maxStepLossMicros": "50000",
        "maxLeverageMicros": "1000000",
        "maxStepCostMicros": "1000000",
        "aggregateExperimentCapMicros": "25000",
        "shadowMicroCapMicros": "25000",
        "floorScoreMicros": "100000",
        "learningRateMicros": "500000",
        "decay": {"returnBoundMicros": "100000", "betMicros": "2000000", "thresholdMultiplier": "2"},
        "sleeves": [
            {
                "sleeveId": name,
                "manifestGen": 0,
                "ownedSymbols": list(owned),
                "initialScoreMicros": "1000000",
                "maxWeightMicros": str(cap),
            }
            for name, owned, cap in zip(
                IDS, (("B0SLEEVE",), ("MACROV3SLEEVE",), SYMBOLS), (500000, 500000, 25000), strict=True
            )
        ],
    }
    init = [
        action
        for name in IDS[:2]
        for action in (
            {"_tag": "ApplyEvidence", "sleeveId": name, "evidenceGen": 0},
            {"_tag": "QualifyPaper", "sleeveId": name},
            {"_tag": "PromoteShadow", "sleeveId": name, "killEpoch": 0},
        )
    ]
    sessions = []
    for i, day in enumerate(dates):
        actions = init if i == 0 else []
        if admitted and i == ADMISSION:
            actions = [{"_tag": "AuthorizeMicroExperiment", "sleeveId": IDS[-1], "killEpoch": 0}]
        decay = (*rounded[i, :2], rounded[i, 2] - baseline[i])
        sessions.append(
            {
                "sessionDate": str(day),
                "actions": actions,
                "marketAvailable": True,
                "carryReturnMicros": "0",
                "realizedCostMicros": "0",
                "observations": [
                    {
                        "sleeveId": sleeve,
                        "returnMicros": str(value),
                        "decayDiffMicros": str(diff),
                        "manifestGen": 0,
                        "hasPendingExposure": False,
                    }
                    for sleeve, value, diff in zip(IDS, rounded[i], decay, strict=True)
                ],
            }
        )
    return {"schemaVersion": "bayn.shadow-compounding-replay.v1", "config": config, "sessions": sessions}


def _compare_shadow(control: dict, treatment: dict, dates: np.ndarray) -> dict:
    before, after = control["snapshots"], treatment["snapshots"]
    if any([row["sessionDate"] for row in s] != dates.tolist() for s in (before, after)):
        raise ValueError("shadow reports must span the exact same development calendar")
    if before[:ADMISSION] != after[:ADMISSION]:
        raise ValueError("counterfactual changed before the sole intervention")
    weights = [
        next((int(w["weightMicros"]) for w in row["openingPlan"]["sleeveWeights"] if w["sleeveId"] == IDS[-1]), 0)
        for row in after
    ]
    control_wealth, treatment_wealth = (int(s[-1]["closingWealthMicros"]) for s in (before, after))
    if min(control_wealth, treatment_wealth) <= 0 or not 0 < max(weights) <= 25000:
        raise ValueError("matched replay requires positive terminal wealth and a nonzero capped candidate allocation")
    with localcontext() as context:
        context.prec = 45
        marginal = (Decimal(treatment_wealth) / Decimal(control_wealth)).ln()
    return {
        "admission_date": str(dates[ADMISSION]),
        "exact_terminal_wealth_ratio": f"{treatment_wealth}/{control_wealth}",
        "marginal_cumulative_log_growth": str(marginal),
        "candidate_weight_sessions": sum(w > 0 for w in weights),
        "maximum_candidate_weight_micros": max(weights),
        "candidate_terminal_lifecycle": next(s["lifecycle"] for s in after[-1]["sleeves"] if s["sleeveId"] == IDS[-1]),
        "control_cumulative_log_growth": control["cumulativeLogGrowth"],
        "treatment_cumulative_log_growth": treatment["cumulativeLogGrowth"],
    }


def _manifest(canonical: dict, strategy_sha: str) -> dict:
    record = json.loads(REGISTRY.read_bytes())["records"][0]
    cohort = record["cohort"]
    born = datetime.fromisoformat(record["committedAt"]) + timedelta(milliseconds=1)
    return {
        "schemaVersion": "bayn.recursive-candidate-manifest.v1",
        "candidateId": IDS[-1],
        "cohortId": cohort["cohortId"],
        "cohortDigest": record["cohortDigest"],
        "generation": 1,
        "family": "equity-residual-pca-mpc",
        "evaluationMode": "retrospective-only",
        "universe": list(SYMBOLS),
        "parameters": {
            "pcaWindowSessions": PCA_WINDOW,
            "eigenfactorCount": PRIMARY.factors,
            "cadenceSessions": PRIMARY.cadence,
            "controller": PRIMARY.controller,
            "strategySourceSha256": strategy_sha,
            "packSha256": canonical["preregistration"]["pack_sha256"],
        },
        "oneWaySlippageBps": 5,
        "impactCoeffBps": 10,
        "targetAumUsd": 250000,
        "referenceAdvUsd": 50000000,
        "cohortAlphaNumerator": cohort["alphaNumerator"],
        "cohortAlphaDenominator": cohort["alphaDenominator"],
        "bornAt": born.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }


def _check_cuda(panel: Path, gpu_path: Path, canonical: dict, dates: np.ndarray, family: np.ndarray) -> dict:
    primary = GRID.index(PRIMARY)
    transport = json.loads((gpu_path / "transport.json").read_bytes())
    measured = json.loads((gpu_path / "gpu.json").read_bytes())
    files = transport.get("files")
    if (
        not isinstance(files, dict)
        or set(files) != {"checkpoint.npz", "gpu.json"}
        or transport["runtimes_after_cleanup"] != []
        or transport["panel_sha256"] != sha256_file(panel)
        or measured["prereg_sha256"] != sha256_file(PREREGISTRATION)
        or measured["sealed_looks"] != 0
        or measured["sessions"] != SESSIONS
        or measured["trials"] != len(GRID)
        or measured["cpcv_folds"] != 20
        or measured["bootstrap"]["draws"] != DRAWS
        or set(measured["omissions_sharpe_5_10bp"]) != SECTORS.keys()
        or tuple(measured["primary_initialization_stress"]["seeds"]) != START_SEEDS
        or len(measured["primary_initialization_stress"]["fold_oos_sharpe_5_10bp"]) != 20
        or measured["parity"]["parity_pass"] is not True
        or measured["cuda_elapsed_seconds"] <= 0
        or not all(measured[key] for key in ("device_name", "torch", "cuda"))
        or any(
            (gpu_path / name).stat().st_size != size or sha256_file(gpu_path / name) != digest
            for name, (size, digest) in files.items()
        )
    ):
        raise ValueError("CUDA checkpoint must bind the exact registered panel, completed workload and cleanup")
    with np.load(gpu_path / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if not np.array_equal(checkpoint["dates"], dates) or tuple(checkpoint["trial_ids"]) != tuple(
            t.label for t in GRID
        ):
            raise ValueError("CUDA checkpoint dates and preregistered trials must match")
        measured_returns = checkpoint["net_returns"]
        gpu_train, gpu_test = checkpoint["train_sharpe"], checkpoint["test_sharpe"]

    np.testing.assert_allclose(measured_returns, family[:, [2, 3]], rtol=1e-5, atol=2e-7)
    for i, bp in enumerate((5, 10)):
        expected = [float("nan") if s is None else s for s in canonical["cpcv"][str(bp)]["selected_test_sharpe"]]
        np.testing.assert_allclose(gpu_test[:, i, primary], expected, rtol=1e-5, atol=2e-6, equal_nan=True)
    pbo = [
        compute_pbo(gpu_train[:, i], gpu_test[:, i], tuple(t.label for t in GRID)).pbo
        if np.isfinite(gpu_train[:, i]).all() and np.isfinite(gpu_test[:, i]).all()
        else None
        for i in range(2)
    ]
    return {
        "cuda_checkpoint_verified": True,
        "cuda_vs_canonical_max_abs_daily_return_diff_5_10bp": float(
            np.max(np.abs(measured_returns - family[:, [2, 3]]))
        ),
        "cuda_cpcv_pbo_5_10bp": pbo,
    }


def run(panel: Path, canonical_path: Path, output: Path, *, gpu_path: Path | None = None) -> dict:
    dates, marks, base = read_panel(panel)
    canonical = json.loads(canonical_path.read_bytes())
    registration = canonical["preregistration"]
    expected_paths = registration["trial_path_sha256"]
    if (
        canonical["experiment_id"] != IDS[-1]
        or not canonical["dev_gates"]["causality"]
        or not all(p["bitwise_equal_prefix"] for p in canonical["causality"])
        or registration["selected"] != PRIMARY.label
        or registration["cpcv_test_groups"] != 3
        or registration["missing_quote_policy"] != "defer the whole rebalance to the next fully quoted open"
        or set(expected_paths) != {trial.label for trial in GRID}
        or registration["strategy_sha256"] != sha256_file(ROOT / "scripts/alpha36-strategy.py")
    ):
        raise ValueError("expected the registered canonical ALPHA-36 evaluation")
    binding = _bound_source(canonical["git_commit"])
    torch.set_num_threads(1)
    data = torch.from_numpy(np.ascontiguousarray(marks))
    risk = risk_inputs(data)
    training = torch.ones((len(marks), 1), dtype=torch.bool)
    forecasts = {k: ou_forecast(risk, k, training) for k in (3, 5)}
    paths = solve_paths(data, risk, forecasts, GRID, (0,) * len(GRID))
    tape = OpeningReplay(dates, marks[..., (0, 0, 1, 1)])
    returns = []
    for i, trial in enumerate(GRID):
        weights, mask = paths.weights[:, i].numpy(), paths.events[:, i].numpy()
        if hashlib.sha256(weights.tobytes() + mask.tobytes()).hexdigest() != expected_paths[trial.label]:
            raise ValueError(f"CPU formal input does not match the canonical target digest for {trial.label}")
        returns.append(
            tape.run(
                weights, COSTS, annual_borrow=0.005, long_only=None, rebalance_mask=mask, defer_unquoted=True
            ).returns.T
        )
    family = np.stack(returns, -1)
    primary = GRID.index(PRIMARY)
    for i, bp in enumerate(COSTS):
        for key, val in performance(family[:, i, primary], 252).items():
            if val != canonical["cost_surface"][str(bp)][key]:
                raise ValueError(f"formal input could not reproduce the canonical {bp} bp result")
    record = json.loads(REGISTRY.read_bytes())["records"][0]
    manifest = _manifest(canonical, binding)
    discovery = {
        "manifest": manifest,
        "registeredCohort": record["cohort"],
        "candidateReturns": family[:, 0, primary].tolist(),
        "familyReturnMatrix": family[:, 0].T.tolist(),
        "incumbentSleeveReturns": base.T.tolist(),
        "incumbentPortfolioReturns": base.mean(1).tolist(),
        "totalTrialsEvaluated": len(GRID),
        "cpcvDesign": {"testGroups": 3, "purgeBars": 20, "embargoBars": 5},
    }
    with TemporaryDirectory(prefix="alpha36-formal-") as scratch:
        request = Path(scratch) / "discovery.json"
        _write(request, discovery)
        formal = _cli("run-recursive-discovery.ts", request, "--registry", REGISTRY)
        reports = []
        for admitted in (False, True):
            shadow = Path(scratch) / f"shadow-{admitted}.json"
            _write(shadow, _shadow_input(dates, np.column_stack((base, family[:, 2, primary])), admitted=admitted))
            reports.append(_cli("run-meta-allocator-shadow.ts", "--input", shadow))
    if any(json.loads(blob)["grantsLiveCapitalAuthority"] is not False for blob in (formal, *reports)):
        raise ValueError("retrospective proof must not grant live capital authority")
    diagnostics = {
        **(_check_cuda(panel, gpu_path, canonical, dates, family) if gpu_path else {"cuda_checkpoint_verified": False}),
        "canonical_sha256": sha256_file(canonical_path),
        "strategy_source_sha256": binding,
        "rtx_unquoted_dates": dates[~tape.quoted[:, SYMBOLS.index("RTX")]].tolist(),
        "shadow": _compare_shadow(json.loads(reports[0]), json.loads(reports[1]), dates),
        "sealed_looks": 0,
    }
    output.mkdir(mode=0o700)
    (output / "recursive-discovery.json").write_bytes(formal)
    (output / "shadow-without.json").write_bytes(reports[0])
    (output / "shadow-with.json").write_bytes(reports[1])
    _write(output / "formal-diagnostics.json", diagnostics)
    return diagnostics


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("panel", "canonical", "output"):
        parser.add_argument(arg, type=Path)
    parser.add_argument("--gpu", type=Path, help="verify the live CUDA checkpoint against the canonical CPU replay")
    args = parser.parse_args()
    print(canonical_json_dumps(run(args.panel, args.canonical, args.output, gpu_path=args.gpu)))
