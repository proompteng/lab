"""Bind ALPHA-34's canonical and CUDA evidence to the two formal Bayn replays."""

import argparse
import json
import subprocess
from datetime import UTC, datetime
from decimal import Decimal, localcontext
from pathlib import Path

import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS, SYMBOLS, load_panel
from bayn_research.experiments.alpha34_bab_semibeta import (
    COSTS,
    EMBARGO,
    GRID,
    PRIMARY,
    PURGE,
    TEST_GROUPS,
    device_aims,
    period_mask,
    replay,
    target,
)
from bayn_research.experiments.run_alpha34 import CHECKPOINT, REPORT, _payload, _write_json
from bayn_research.kernels.bab_semibeta_ops import rolling_features
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file
from bayn_research.playground.evaluate import _path_hash
from bayn_research.validation.cpcv import ANNUAL_SESSIONS, annualized_sharpe
from bayn_research.validation.portfolio import OpeningReplay

REPO = ROOT.parents[2]
REGISTRY = ROOT / "experiments" / "cohort-registry.json"
PROTOCOL = ROOT / "experiments" / "studies" / "alpha34" / "protocol.md"
LEGACY_PROTOCOL = "services/bayn/research/experiments/reports/alpha34-protocol.md"
INCUMBENTS = ("B0", "Macro V3")
SLEEVES = (*INCUMBENTS, "ALPHA-34")


def _git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=REPO)


def _committed_protocol_bytes(commit: str) -> bytes:
    protocol = PROTOCOL.relative_to(REPO).as_posix()
    for candidate in (protocol, LEGACY_PROTOCOL):
        try:
            return _git("show", f"{commit}:{candidate}")
        except subprocess.CalledProcessError:
            continue
    return _git("show", f"{commit}:{protocol}")


def _run(tool: str, input_path: Path, output_path: Path, *args: str) -> dict:
    entry = ROOT.parent / "tools" / tool
    raw = subprocess.check_output(["bun", "--no-install", str(entry), str(input_path), *args], cwd=REPO)
    decoded = json.loads(raw)
    with output_path.open("xb") as stream:
        stream.write(raw)
    if decoded.get("grantsLiveCapitalAuthority") is not False:
        raise ValueError("formal replay must be advisory")
    return decoded


def _check_checkpoint(path: Path, panel, gpu, features, weights, mask, returns) -> dict:
    if sha256_file(path) != gpu["checkpoint_sha256"]:
        raise ValueError("CUDA checkpoint SHA-256 does not match its receipt")
    rows = np.flatnonzero(mask[:-1])
    samples = rows[[0, len(rows) // 2, -1]]
    with np.load(path, allow_pickle=False) as saved:
        np.testing.assert_array_equal(saved["dates"], panel.dates)
        np.testing.assert_array_equal(saved["symbols"], SYMBOLS)
        np.testing.assert_array_equal(saved["trade_signal_rows"], rows)
        np.testing.assert_array_equal(saved["signal_sample_rows"], samples)
        np.testing.assert_array_equal(saved["trial_ids"], sorted(GRID))
        np.testing.assert_allclose(saved["target_weights"], weights[rows], atol=1e-11, rtol=0)
        np.testing.assert_allclose(saved["signal_features"], features.values.numpy()[samples], atol=1e-9, rtol=0)
        np.testing.assert_allclose(saved["primary_returns_5bp"], returns, atol=1e-11, rtol=0)
        return {
            "checked_snapshot_rows": len(samples),
            "checked_rebalance_targets": len(rows),
            "max_daily_return_delta": float(abs(saved["primary_returns_5bp"] - returns).max()),
            "max_target_delta": float(abs(saved["target_weights"] - weights[rows]).max()),
        }


def _quote_audit(dates, bars, weights) -> dict:
    rtx = SYMBOLS.index("RTX")
    gap = int(np.searchsorted(dates, "2020-03-31"))
    resume = int(np.searchsorted(dates, "2020-04-06"))
    if dates[gap] != "2020-03-31" or dates[resume] != "2020-04-06" or np.isfinite(bars[gap:resume, rtx, 0]).any():
        raise ValueError("registered RTX opening quote gap changed")
    mask = np.zeros(len(dates), dtype=bool)
    mask[[gap - 2, gap - 1]] = True
    if (weights[mask, rtx] == 0).any():
        raise ValueError("RTX audit needs nonzero held and intended RTX positions")
    actual = replay(OpeningReplay(dates, bars), weights, mask, (5,), orders=True)
    changed = bars.copy()
    changed[resume, :, 3] *= 1.1  # Alter the reopening day's close, not its opening quote.
    stress = replay(OpeningReplay(dates, changed), weights, mask, (5,), orders=True)
    if (
        not actual.stale_holding_days[0, gap:resume].all()
        or not actual.order_units[0, gap - 1, rtx]
        or actual.order_units[:, gap:resume].any()
        or not actual.order_units[0, resume, rtx]
        or actual.order_units[:, : resume + 1].tobytes() != stress.order_units[:, : resume + 1].tobytes()
        or actual.returns[0, resume] == stress.returns[0, resume]
    ):
        raise ValueError("RTX pre-open quote admission or sized-order causality failed")
    return {
        "first_unquoted": str(dates[gap]),
        "first_resumed": str(dates[resume]),
        "sessions_deferred_without_partial_fill": resume - gap,
        "order_units_equal_before_reopening_close": True,
    }


def _shadow_input(dates, baseline, carry, primary=None, *, start=0) -> dict:
    sleeves = INCUMBENTS if primary is None else SLEEVES
    returns = baseline if primary is None else np.column_stack((baseline, primary))
    configs = [
        {
            "sleeveId": id_,
            "manifestGen": 0,
            "ownedSymbols": [index],
            "initialScoreMicros": score,
            "maxWeightMicros": cap,
        }
        for id_, index, score, cap in zip(
            sleeves,
            ("B0-INDEX", "MACRO-V3-INDEX", "ALPHA34-INDEX")[: len(sleeves)],
            ("2000000", "1000000", "1000000")[: len(sleeves)],
            ("250000", "650000", "25000")[: len(sleeves)],
            strict=True,
        )
    ]
    opening_actions = [
        {"_tag": action, "sleeveId": id_, **fields}
        for id_ in INCUMBENTS
        for action, fields in (
            ("ApplyEvidence", {"evidenceGen": 0}),
            ("QualifyPaper", {}),
            ("PromoteShadow", {"killEpoch": 0}),
        )
    ]

    def micros(value: float) -> str:
        return str(round(float(value) * 1_000_000))

    sessions = []
    for t, session in enumerate(dates):
        actions = opening_actions if t == 0 else []
        if primary is not None and t == start:
            actions = [*actions, {"_tag": "AuthorizeMicroExperiment", "sleeveId": SLEEVES[-1], "killEpoch": 0}]
        sessions.append(
            {
                "sessionDate": str(session),
                "actions": actions,
                "marketAvailable": True,
                "carryReturnMicros": micros(carry[t]),
                "realizedCostMicros": "0",
                "observations": [
                    {
                        "sleeveId": id_,
                        "manifestGen": 0,
                        "hasPendingExposure": False,
                        "returnMicros": micros(ret),
                        "decayDiffMicros": micros(ret - carry[t]),
                    }
                    for id_, ret in zip(sleeves, returns[t], strict=True)
                ],
            }
        )
    return {
        "schemaVersion": "bayn.shadow-compounding-replay.v1",
        "config": {
            "initialWealthMicros": "100000000000",
            "initialPeakMicros": "100000000000",
            "maxDrawdownMicros": "150000",
            "maxStepLossMicros": "50000",
            "maxLeverageMicros": "1000000",
            "maxStepCostMicros": "1000000",
            "aggregateExperimentCapMicros": "50000",
            "shadowMicroCapMicros": "25000",
            "floorScoreMicros": "100000",
            "learningRateMicros": "500000",
            "decay": {"returnBoundMicros": "250000", "betMicros": "1000000", "thresholdMultiplier": "2"},
            "sleeves": configs,
        },
        "sessions": sessions,
    }


def _shadow_summary(control: dict, augmented: dict, dates: np.ndarray, start: int) -> dict:
    control_rows, augmented_rows = control["snapshots"], augmented["snapshots"]
    exposures = []
    for i, (base, extra) in enumerate(zip(control_rows, augmented_rows, strict=True)):
        if base["sessionDate"] != dates[i] or extra["sessionDate"] != dates[i]:
            raise ValueError("shadow sleeve and control dates differ")
        if i < start and base["closingWealthMicros"] != extra["closingWealthMicros"]:
            raise ValueError("control and treatment must have the same wealth before candidate admission")
        exposures.append(
            sum(
                int(row["weightMicros"])
                for row in extra["openingPlan"]["sleeveWeights"]
                if row["sleeveId"] == SLEEVES[-1]
            )
        )
    if len(exposures) != len(dates) or not 0 < max(exposures) <= 25_000:
        raise ValueError("shadow comparison must exercise a positive, micro-capped candidate weight")
    c, a = (int(rows[-1]["closingWealthMicros"]) for rows in (control_rows, augmented_rows))
    with localcontext() as context:
        context.prec = 40
        lift = (Decimal(a) / Decimal(c)).ln()
    return {
        "control_final_wealth_micros": str(c),
        "augmented_final_wealth_micros": str(a),
        "marginal_log_growth": str(lift),
        "marginal_log_growth_annualized_bps": float(lift) * ANNUAL_SESSIONS * 10_000 / len(dates),
        "first_candidate_allocation": str(dates[np.flatnonzero(exposures)[0]]),
        "candidate_allocated_sessions": int(np.count_nonzero(exposures)),
        "candidate_max_weight_micros": max(exposures),
        "control_barrier_breaches": sum(not row["survivedBarrier"] for row in control_rows),
        "augmented_barrier_breaches": sum(not row["survivedBarrier"] for row in augmented_rows),
        "grantsLiveCapitalAuthority": False,
    }


def evaluate(pack_path: Path, panel_path: Path, canonical_path: Path, cuda: Path, output: Path, commit: str) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    panel = load_panel(panel_path)
    canonical = json.loads(canonical_path.read_bytes())
    gpu = json.loads((cuda / REPORT).read_bytes())
    if _committed_protocol_bytes(commit) != PROTOCOL.read_bytes():
        raise ValueError("working protocol differs from the preregistered bytes")
    if (
        canonical["experiment_id"] != "ALPHA-34"
        or canonical["preregistration"]["selected"] != PRIMARY
        or canonical["preregistration"]["pack_sha256"] != pack.sha256
        or tuple(canonical["universe"]) != SYMBOLS
        or gpu["panel_sha256"] != sha256_file(panel_path)
        or gpu["payload_sha256"] != _payload(panel_path).sha256
        or set(gpu["trials"]) != set(GRID)
        or gpu["runtimes_after_cleanup"] != []
    ):
        raise ValueError("ALPHA-34 formal entry requires the bound development, CUDA and canonical receipts")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as data:
        all_symbols = data["equity_symbols"].tolist()
        bars = data["equity_bars"][:, [all_symbols.index(s) for s in SYMBOLS]]
        np.testing.assert_array_equal(panel.dates, data["equity_dates"])
        np.testing.assert_array_equal(panel.marks, bars[..., (0, 3)])
        np.testing.assert_array_equal(panel.baseline, data["baseline"])
    min_adv = float(np.nanmedian(bars[:, : len(STOCKS), 3] * bars[:, : len(STOCKS), 4], axis=0).min())
    torch.set_num_threads(2)
    features = rolling_features(torch.from_numpy(np.ascontiguousarray(panel.marks[..., 1])))
    aims = {name: weights.numpy() for name, weights in device_aims(features).items()}
    tape = OpeningReplay(panel.dates, bars)
    weights = target(aims, PRIMARY)
    mask = period_mask(len(panel.dates), GRID[PRIMARY][1])
    paths = {}
    for label in sorted(GRID):
        trial, event = np.ascontiguousarray(target(aims, label)), period_mask(len(panel.dates), GRID[label][1])
        if _path_hash(trial, event) != canonical["preregistration"]["trial_path_sha256"][label]:
            raise ValueError(f"{label} does not reproduce the canonical trial")
        path = replay(tape, trial, event)
        for bp, row in zip(COSTS, path.returns, strict=True):
            np.testing.assert_allclose(
                annualized_sharpe(row), gpu["trials"][label]["sharpe"][str(bp)], atol=1e-9, rtol=0
            )
        paths[label] = path
    for bp in ("5", "10"):
        fold = canonical["cpcv"][bp]
        if not fold["complete_folds"] or fold["pbo"] != gpu["cpcv"][bp]["pbo"]:
            raise ValueError(f"GPU CPCV selection differs at {bp} bp")
        np.testing.assert_allclose(
            fold["selected_test_sharpe"], gpu["cpcv"][bp]["selected_test_sharpe"], atol=1e-9, rtol=0
        )

    primary = paths[PRIMARY]
    realized = primary.returns[COSTS.index(5)]
    checked = _check_checkpoint(cuda / CHECKPOINT, panel, gpu, features, weights, mask, realized)
    quote_audit = _quote_audit(panel.dates, bars, weights)
    born = datetime.fromisoformat(_git("show", "-s", "--format=%cI", commit).decode().strip()).astimezone(UTC)
    record = next(
        row
        for row in json.loads(_git("show", f"HEAD:{REGISTRY.relative_to(REPO).as_posix()}"))["records"]
        if row["cohortId"] == "bayn-alpha-research-01"
    )
    cohort = record["cohort"]
    signal, cadence, neutrality = GRID[PRIMARY]
    formal = {
        "manifest": {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": "ALPHA-34",
            "cohortId": record["cohortId"],
            "cohortDigest": record["cohortDigest"],
            "generation": 1,
            "family": "equity-bab-semibeta",
            "evaluationMode": "retrospective-only",
            "universe": [*STOCKS, "SHY"],
            "parameters": {
                "signal": signal,
                "cadenceSessions": cadence,
                "neutrality": neutrality,
                "varianceShareCapBps": 1000,
                "protocolSha256": sha256_file(PROTOCOL),
                "packSha256": pack.sha256,
            },
            "oneWaySlippageBps": 5,
            "impactCoeffBps": 10,
            "targetAumUsd": 250_000,
            "referenceAdvUsd": min_adv,
            "cohortAlphaNumerator": cohort["alphaNumerator"],
            "cohortAlphaDenominator": cohort["alphaDenominator"],
            "bornAt": born.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        },
        "registeredCohort": cohort,
        "candidateReturns": primary.returns[0].tolist(),
        "familyReturnMatrix": [path.returns[0].tolist() for path in paths.values()],
        "incumbentSleeveReturns": panel.baseline.T.tolist(),
        "incumbentPortfolioReturns": panel.baseline.mean(axis=1).tolist(),
        "totalTrialsEvaluated": len(GRID),
        "cpcvDesign": {"testGroups": TEST_GROUPS, "purgeBars": PURGE, "embargoBars": EMBARGO},
    }
    output.mkdir()
    _write_json(output / "recursive-input.json", formal)
    committed = output / "committed-registry.json"
    committed.write_bytes(_git("show", f"HEAD:{REGISTRY.relative_to(REPO).as_posix()}"))
    result = _run(
        "run-recursive-discovery.ts",
        output / "recursive-input.json",
        output / "recursive.json",
        "--registry",
        str(committed),
    )
    if result["prospectiveSelectorEValue"] is not None or result["retrospectiveOnly"] is not True:
        raise ValueError("ALPHA-34 cannot consume prospective cohort alpha")
    opens = np.flatnonzero(primary.turnover[COSTS.index(5)])
    first_fill = int(opens[0])
    shy, spy = panel.marks[:, -1, 1], panel.marks[:, -2, 1]
    carry = np.r_[0.0, shy[1:] / shy[:-1] - 1]
    reports = []
    for label, sleeve in (("control", None), ("augmented", realized)):
        path = output / f"shadow-{label}-input.json"
        _write_json(path, _shadow_input(panel.dates, panel.baseline, carry, sleeve, start=first_fill))
        reports.append(
            _run("run-meta-allocator-shadow.ts", Path("--input"), output / f"shadow-{label}.json", str(path))
        )
    summary = {
        "recursive_verdict": result["verdict"],
        "minimum_median_dollar_adv": min_adv,
        "shadow": _shadow_summary(*reports, panel.dates, first_fill),
        "cuda_checkpoint_readback": checked,
        "rtx": quote_audit,
        "primary_realized_raw_spy_beta": float(
            np.cov(realized[1:], spy[1:] / spy[:-1] - 1)[0, 1] / np.var(spy[1:] / spy[:-1] - 1, ddof=1)
        ),
        "sealed_looks": 0,
    }
    _write_json(output / "summary.json", summary)
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("pack", "panel", "canonical", "cuda", "output"):
        parser.add_argument(arg, type=Path)
    parser.add_argument("--commit", required=True, help="preregistration commit")
    args = parser.parse_args()
    print(json.dumps(evaluate(args.pack, args.panel, args.canonical, args.cuda, args.output, args.commit), indent=2))
