"""Preregister and replay the existing Bayn recursive and shadow evaluators on ALPHA-30."""

from __future__ import annotations

import argparse
import datetime as dt
import io
import json
import math
import os
import subprocess
import zipfile
from pathlib import Path

import numpy as np

from bayn_research.experiments.alpha30_eval import (
    EMBARGO,
    HYPOTHESIS,
    NULL_BLOCK,
    NULL_REPS,
    NULL_SEED,
    PARITY_ATOL,
    PHASES,
    PRIMARY_INDEX,
    PURGE,
    TEST_GROUPS,
    TRIAL_NAMES,
    build,
)
from bayn_research.experiments.alpha30_panel import CUTOFF, START, load_panel
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.run_alpha30 import EXPERIMENT, daily_stocks, json_bytes, universe
from bayn_research.kernels.pead_ops import BORROW, FEES, PRIMARY, TRIALS, VARIANCE_CAP, target_changes
from bayn_research.playground.dev_pack import ROOT, sha256_file
from bayn_research.validation.portfolio import OpeningReplay

COHORT = "alpha30-pead-v1"
CAPACITY = {"oneWaySlippageBps": 5, "impactCoeffBps": 10, "targetAumUsd": 250_000}
SCALE = 1_000_000
SERVICE = ROOT.parent


def write(path: Path, value) -> None:
    with path.open("xb") as stream:
        stream.write(json_bytes(value))


def _bun(tool: str, *args: Path | str) -> dict:
    run = subprocess.run(
        ["bun", f"tools/{tool}.ts", *map(str, args)], cwd=SERVICE, stdout=subprocess.PIPE, text=True, check=False
    )
    if run.returncode:
        raise RuntimeError(f"{tool} exited {run.returncode}: {run.stdout.strip()[:2000]}")
    return json.loads(run.stdout)


def _utc() -> str:
    return dt.datetime.now(dt.UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def register(directory: Path, panel_metadata: Path) -> None:
    directory.mkdir(mode=0o700)
    source = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    cohort, registry = directory / "cohort.json", directory / "registry.json"
    committed_at = _utc()
    write(
        cohort,
        {
            "cohort": {"cohortId": COHORT, "memberIds": list(TRIAL_NAMES), "alphaNumerator": 1, "alphaDenominator": 40},
            "committedAt": committed_at,
        },
    )
    _bun("run-recursive-discovery", "--register-cohort", cohort, registry)
    born_at = _utc()
    if born_at <= committed_at:
        raise ValueError("cohort registration must precede birth")
    write(
        directory / "protocol.json",
        {
            "schema": "bayn.alpha30.preregistration.v1",
            "experiment": EXPERIMENT,
            "hypothesis": HYPOTHESIS,
            "commit": source,
            "born_at": born_at,
            "universe": list(universe()),
            "dates": [START, CUTOFF],
            "sealed_looks": 0,
            "cohort_registry_sha256": sha256_file(registry),
            "data": json.loads(panel_metadata.read_bytes()),
            "trials": [
                {"id": t.name, "signal": t.signal, "horizon": t.horizon, "weighting": t.weighting} for t in TRIALS
            ],
            "primary": PRIMARY.name,
            "cost_bp": list(FEES),
            "annualized_borrow": BORROW,
            "variance_cap": VARIANCE_CAP,
            "test_groups": TEST_GROUPS,
            "purge_sessions": PURGE,
            "embargo_sessions": EMBARGO,
            "canonical_phase_period": PHASES,
            "null": {
                "block": NULL_BLOCK,
                "replications": NULL_REPS,
                "seed": NULL_SEED,
                "statistic": "primary SR at 5bp",
            },
            "capacity_scenario": {**CAPACITY, "reference_adv": "10th percentile of stock median dollars per day"},
            "shadow_scenario": "0% vs 2.5% candidate cap, same 50% incumbent caps and zero cash return",
        },
    )


def _integer(value: float) -> int:
    # JavaScript Math.round chooses positive infinity on a tie, including for negative inputs.
    return math.floor(float(value) + 0.5)


def _lean_arguments(
    gross: np.ndarray, turnover: np.ndarray, baseline: np.ndarray, adv: float
) -> tuple[list[int], list[int], float]:
    linear, impact = CAPACITY["oneWaySlippageBps"] / 10_000, CAPACITY["impactCoeffBps"] / 10_000
    participation = math.sqrt(CAPACITY["targetAumUsd"] / adv)
    after_linear = gross - turnover * linear
    impact_drag = impact * turnover * np.sqrt(turnover)
    net = after_linear - impact_drag * participation
    correlation = np.corrcoef(net, baseline)[0, 1]
    orthogonality = [
        SCALE,
        _integer(SCALE * net.mean()),
        max(1, _integer(SCALE * net.std(ddof=1))),
        _integer(SCALE * baseline.mean()),
        max(1, _integer(SCALE * baseline.std(ddof=1))),
        _integer(SCALE * correlation),
    ]
    capacity = [
        SCALE,
        _integer(SCALE * after_linear.mean()),
        _integer(SCALE * impact_drag.mean()),
        _integer(SCALE * participation),
    ]
    return orthogonality, capacity, float(net.mean())


def _lean(directory: Path, binary: Path, arguments: dict) -> dict:
    formal = SERVICE / "formal"
    lean_root = directory / "Bayn"
    lean_root.mkdir(mode=0o700)
    version = subprocess.check_output([str(binary), "--version"], text=True).strip()
    pinned = (formal / "lean-toolchain").read_text().strip().split(":v")[-1]
    if not version.startswith(f"Lean (version {pinned},"):
        raise ValueError(f"Expected pinned Lean {pinned}, got {version}")
    env = {**os.environ, "LEAN_PATH": str(directory)}
    for module in ("CompoundingKernel", "TradingScope"):
        subprocess.run(
            [str(binary), "-o", str(lean_root / f"{module}.olean"), f"Bayn/{module}.lean"],
            cwd=formal,
            env=env,
            check=True,
        )
    audit = directory / "VerifyAlpha30.lean"
    lines = [
        "module",
        "public meta import Bayn.CompoundingKernel",
        "public meta import Bayn.TradingScope",
        "",
        '#eval Bayn.currentEntryMarketAllowed "EQUITY"',
        '#eval Bayn.currentEntryMarketAllowed "CRYPTO"',
    ]
    for trial in TRIAL_NAMES:
        block = arguments[trial]
        for name, values in (
            ("hasPositiveMarginalLogGrowth", block["orthogonality"]),
            ("capacityAdjustedNetReturnMicros", block["capacity"]),
        ):
            terms = " ".join(str(value) if value >= 0 else f"({value})" for value in values)
            lines.append(f"#eval Bayn.{name} {terms}")
    audit.write_text("\n".join(lines) + "\n", encoding="utf-8")
    equity, crypto, *measured = subprocess.check_output(
        [str(binary), str(audit)],
        cwd=directory,
        env=env,
        text=True,
    ).splitlines()
    if (equity, crypto) != ("true", "false") or len(measured) != 2 * len(TRIAL_NAMES):
        raise ValueError("Lean trading scope or diagnostics audit did not run")
    results = {}
    for i, name in enumerate(TRIAL_NAMES):
        boolean, net_micros = measured[2 * i : 2 * i + 2]
        if boolean not in {"true", "false"}:
            raise ValueError("Lean orthogonality check did not return a Boolean")
        results[name] = {"orthogonality": boolean == "true", "capacity_net_micros": int(net_micros)}
    return {"version": version, "equity_entry_allowed": True, "crypto_entry_allowed": False, "trials": results}


def recursive(directory: Path, panel, gross: np.ndarray, turnover: np.ndarray, adv: float, binary: Path) -> dict:
    protocol = json.loads((directory / "protocol.json").read_bytes())
    registry = directory / "registry.json"
    if sha256_file(registry) != protocol["cohort_registry_sha256"]:
        raise ValueError("ALPHA-30 cohort registry changed after preregistration")
    (record,) = json.loads(registry.read_bytes())["records"]
    cohort = record["cohort"]
    if tuple(cohort["memberIds"]) != TRIAL_NAMES or record["committedAt"] >= protocol["born_at"]:
        raise ValueError("ALPHA-30 requires the full cohort registered before birth")
    baseline = panel.incumbents.mean(axis=1)
    trials, arguments = {}, {}
    for i, trial in enumerate(TRIALS):
        request = {
            "manifest": {
                "schemaVersion": "bayn.recursive-candidate-manifest.v1",
                "candidateId": trial.name,
                "cohortId": COHORT,
                "cohortDigest": record["cohortDigest"],
                "generation": 1,
                "family": "fundamental-xbrl",
                "universe": panel.symbols.tolist(),
                "evaluationMode": "retrospective-only",
                # The generic manifest requires these fields. Only lookback binds a PEAD knob.
                "parameters": {
                    "lookbackSessions": trial.horizon,
                    "bandMultiplierBps": 10_000,
                    "rebalanceDeadbandBps": 1,
                    "stopAtrMultipleBps": 1,
                    "collarFloorBps": 1,
                    "collarCapBps": 1,
                    "volTargetBps": 1,
                },
                **CAPACITY,
                "referenceAdvUsd": adv,
                "cohortAlphaNumerator": cohort["alphaNumerator"],
                "cohortAlphaDenominator": cohort["alphaDenominator"],
                "bornAt": protocol["born_at"],
            },
            "registeredCohort": cohort,
            **discovery_paths(gross, turnover, i),
            "incumbentSleeveReturns": panel.incumbents.T.tolist(),
            "incumbentPortfolioReturns": baseline.tolist(),
            "totalTrialsEvaluated": len(TRIALS),
            "cpcvDesign": {"testGroups": TEST_GROUPS, "purgeBars": PURGE, "embargoBars": EMBARGO},
        }
        path = directory / f"{trial.name}.recursive-input.json"
        write(path, request)
        evaluation = _bun("run-recursive-discovery", path, "--registry", registry)
        if (
            evaluation.get("retrospectiveOnly") is not True
            or evaluation["grantsLiveCapitalAuthority"] is not False
            or evaluation["prospectiveSelectorEValue"] is not None
        ):
            raise ValueError("Recursive replay must preserve retrospective-only scope without prospective authority")
        trials[trial.name] = evaluation
        orthogonality, capacity, net = _lean_arguments(gross[i], turnover[i], baseline, adv)
        arguments[trial.name] = {"orthogonality": orthogonality, "capacity": capacity, "float_net": net}
    lean = _lean(directory, binary, arguments)
    for trial, evidence in lean["trials"].items():
        actual = trials[trial]["logGrowth"]
        conservative = min(arguments[trial]["float_net"], evidence["capacity_net_micros"] / SCALE)
        if actual["scalarOrthogonalityPassed"] != evidence["orthogonality"] or not math.isclose(
            actual["netExpectedReturnAtTargetAum"], conservative, rel_tol=0, abs_tol=1e-12
        ):
            raise ValueError(f"Lean and recursive output differ for {trial}")
    return {
        "scenario": {**CAPACITY, "referenceAdvUsd": adv},
        "cohort_digest": record["cohortDigest"],
        "trials": trials,
        "lean": lean,
        "lean_arguments": arguments,
    }


def _shadow_input(panel, returns: np.ndarray, candidate: bool) -> dict:
    ids = ("B0", "Macro V3", EXPERIMENT) if candidate else ("B0", "Macro V3")
    # These disjoint incumbent labels are the CLI's reference ownership scenario, not live mandate holdings.
    labels = (["SPY"], ["TLT"], panel.symbols.tolist())
    caps = ("500000", "500000", "25000")
    config = {
        "initialWealthMicros": "100000000000",
        "initialPeakMicros": "100000000000",
        "maxDrawdownMicros": "150000",
        "maxStepLossMicros": "50000",
        "maxLeverageMicros": "1000000",
        "maxStepCostMicros": "0",
        "aggregateExperimentCapMicros": "50000",
        "shadowMicroCapMicros": "25000",
        "floorScoreMicros": "100000",
        "learningRateMicros": "500000",
        "decay": {"returnBoundMicros": "1000000", "betMicros": "100000", "thresholdMultiplier": "2"},
        "sleeves": [
            {
                "sleeveId": sleeve,
                "ownedSymbols": labels[i],
                "manifestGen": 0,
                "initialScoreMicros": "1000000",
                "maxWeightMicros": caps[i],
            }
            for i, sleeve in enumerate(ids)
        ],
    }
    actions = [
        action
        for sleeve in ids[:2]
        for action in (
            {"_tag": "ApplyEvidence", "sleeveId": sleeve, "evidenceGen": 0},
            {"_tag": "QualifyPaper", "sleeveId": sleeve},
            {"_tag": "PromoteShadow", "sleeveId": sleeve, "killEpoch": 0},
        )
    ]
    if candidate:
        actions.append({"_tag": "AuthorizeMicroExperiment", "sleeveId": EXPERIMENT, "killEpoch": 0})
    sessions = []
    for i, day in enumerate(panel.dates):
        b0, macro = panel.incumbents[i]
        net = returns[i]
        observations = []
        for sleeve, rate, diff in zip(ids, (b0, macro, net), (b0, macro, net - (b0 + macro) / 2), strict=False):
            observations.append(
                {
                    "sleeveId": sleeve,
                    "returnMicros": str(_integer(SCALE * rate)),
                    "decayDiffMicros": str(_integer(SCALE * diff)),
                    "manifestGen": 0,
                    "hasPendingExposure": False,
                }
            )
        sessions.append(
            {
                "sessionDate": str(day),
                "actions": actions if i == 0 else [],
                "marketAvailable": True,
                "carryReturnMicros": "0",
                "realizedCostMicros": "0",
                "observations": observations,
            }
        )
    return {"schemaVersion": "bayn.shadow-compounding-replay.v1", "config": config, "sessions": sessions}


def shadow(directory: Path, panel, returns: np.ndarray) -> dict:
    outputs = {}
    for name, include in (("incumbents", False), ("with-candidate", True)):
        request = directory / f"shadow-{name}.input.json"
        write(request, _shadow_input(panel, returns, include))
        value = _bun("run-meta-allocator-shadow", "--input", request)
        snapshots = value["snapshots"]
        if (
            value["grantsLiveCapitalAuthority"]
            or value["source"] != "input"
            or [row["sessionDate"] for row in snapshots] != panel.dates.tolist()
            or any(row["grantsLiveCapitalAuthority"] for row in snapshots)
        ):
            raise ValueError("Shadow output did not cover the complete non-authorizing development clock")
        write(directory / f"shadow-{name}.json", value)
        outputs[name] = {
            "terminal_wealth_micros": snapshots[-1]["closingWealthMicros"],
            "cumulative_log_growth": value["cumulativeLogGrowth"],
            "barrier_breaches": sum(not row["survivedBarrier"] for row in snapshots),
            "candidate_allocation_sessions": sum(
                any(
                    allocation["sleeveId"] == EXPERIMENT and int(allocation["weightMicros"]) > 0
                    for allocation in row["openingPlan"]["sleeveWeights"]
                )
                for row in snapshots
            ),
            "terminal_receipt_sha256": snapshots[-1]["sha256"],
            "report_sha256": sha256_file(directory / f"shadow-{name}.json"),
        }
    before, after = (int(outputs[name]["terminal_wealth_micros"]) for name in ("incumbents", "with-candidate"))
    if min(before, after) <= 0 or outputs["with-candidate"]["candidate_allocation_sessions"] <= 0:
        raise ValueError("Shadow marginal lift needs positive terminal wealth and actual candidate allocations")
    lift = math.log1p((after - before) / before)
    return {
        "scenarios": outputs,
        "wealth_difference_micros": str(after - before),
        "cumulative_marginal_log_lift": lift,
        "annualized_marginal_log_lift_bp": 10_000 * 252 / len(panel.dates) * lift,
        "grants_live_capital_authority": False,
    }


def evaluate(pack: Path, packet: Path, result: Path, transport: Path, directory: Path, binary: Path) -> dict:
    import torch

    torch.set_num_threads(4)
    protocol = json.loads((directory / "protocol.json").read_bytes())
    bridge = json.loads(transport.read_bytes())
    if (
        bridge["runtimes_after_cleanup"] != []
        or sha256_file(result) != bridge["gpu_study_sha256"]
        or bridge["panel_sha256"] != protocol["data"]["panel_sha256"]
    ):
        raise ValueError("Formal replay requires digest-verified CUDA output and confirmed runtime cleanup")
    panel = load_panel(packet, bridge["panel_sha256"], universe())
    pack_sha, dates, bars, incumbents = daily_stocks(pack)
    if (
        pack_sha != protocol["data"]["pack_sha256"]
        or not np.array_equal(dates, panel.dates)
        or not np.array_equal(bars[..., :4], panel.bars, equal_nan=True)
        or not np.array_equal(incumbents, panel.incumbents)
    ):
        raise ValueError("Formal replay requires the same Galactic pre-cutoff pack as the GPU run")
    with (
        zipfile.ZipFile(result) as archive,
        np.load(io.BytesIO(archive.read("checkpoints.npz")), allow_pickle=False) as ckpt,
    ):
        if tuple(ckpt["trial_ids"]) != TRIAL_NAMES or not np.array_equal(ckpt["dates"], panel.dates):
            raise ValueError("GPU checkpoints do not match the registered trial family and calendar")
        gross, net5 = ckpt["gross"], ckpt["net5"]
    targets, *_ = build(panel, "cpu")
    opening = OpeningReplay(dates, bars)
    paths = [
        opening.run(weights, (0, 5), annual_borrow=BORROW, long_only=None, rebalance_mask=mask, defer_unquoted=True)
        for weights, mask in zip(targets.numpy(), target_changes(targets).numpy(), strict=True)
    ]
    cpu = np.stack([p.returns for p in paths])
    turnover = np.stack([p.turnover[0] for p in paths])
    diagnostic = float(np.max(np.abs(cpu - np.stack([gross, net5], axis=1))))
    if not math.isfinite(diagnostic) or diagnostic > PARITY_ATOL:
        raise ValueError(f"Galactic OpeningReplay disagrees with GPU checkpoints: {diagnostic}")
    adv = float(np.quantile(np.nanmedian(bars[..., 3] * bars[..., 4], axis=0), 0.10))
    return {
        "schema": "bayn.alpha30.formal-evaluation.v1",
        "sealed_looks": 0,
        "gpu_sha256": bridge["gpu_study_sha256"],
        "preregistration_sha256": sha256_file(directory / "protocol.json"),
        "galactic_opening_replay_max_abs": diagnostic,
        "recursive": recursive(directory, panel, gross, turnover, adv, binary),
        "shadow": shadow(directory, panel, net5[PRIMARY_INDEX]),
    }


def main() -> None:
    commands = argparse.ArgumentParser(description=__doc__)
    modes = commands.add_subparsers(dest="command", required=True)
    prep = modes.add_parser("register")
    prep.add_argument("directory", type=Path)
    prep.add_argument("panel_metadata", type=Path)
    form = modes.add_parser("evaluate")
    for arg in ("pack", "packet", "result", "transport", "directory", "lean", "output"):
        form.add_argument(arg, type=Path)
    args = commands.parse_args()
    if args.command == "register":
        register(args.directory.resolve(), args.panel_metadata)
    else:
        write(
            args.output,
            evaluate(
                args.pack, args.packet, args.result, args.transport, args.directory.resolve(), args.lean.resolve()
            ),
        )


if __name__ == "__main__":
    main()
