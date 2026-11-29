"""Score the frozen ALPHA-25 roster through the canonical playground and recursive discovery."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import numpy as np

from bayn_research.experiments.alpha25_data import HEDGE, STOCKS, load_payload
from bayn_research.experiments.alpha25_gpu import EMBARGO, PURGE
from bayn_research.models.intraday_deep_loggrowth import EXCLUSIONS, HOLD, MAX_VARIANCE_SHARE, REFIT, TRIAL_GRID, WINDOW
from bayn_research.playground.dev_pack import load_daily, open_pack, sha256_file

ROOT = Path(__file__).resolve().parents[6]
CLI = ("bun", str(ROOT / "services/bayn/tools/run-recursive-discovery.ts"))
HYPOTHESIS = (
    "Risk-balanced nonlinear microstructure and sparse Lou-Polk-Skouras entries improve net development "
    "log-growth without a dominant name."
)


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def save(path: Path, value) -> None:
    with path.open("x") as out:
        out.write(json.dumps(value, indent=2, allow_nan=False) + "\n")


def register(output: Path) -> None:
    cohort = {"cohortId": "alpha25-dev-v1", "memberIds": list(TRIAL_GRID), "alphaNumerator": 1, "alphaDenominator": 40}
    path = output / "cohort.json"
    save(path, {"cohort": cohort, "committedAt": now()})
    response = subprocess.check_output([*CLI, "--register-cohort", path, output / "registry.json"], cwd=ROOT)
    save(output / "registration.json", json.loads(response))


def validate_results(results: Path, data_path: Path) -> str:
    study = json.loads((results / "study.json").read_bytes())
    if study["device"] != "CPU diagnostic":
        colab = json.loads((results / "colab.json").read_bytes())
        if (
            colab["runtimes_after_cleanup"]
            or colab["input_sha256"] != sha256_file(data_path / "equity.npz")
            or colab["ranges_sha256"] != sha256_file(data_path / "ranges.npz")
        ):
            raise ValueError("Colab cleanup or input digests are unconfirmed")
        for name in ("study.json", "models.npz", "folds.npz"):
            if colab[name] != sha256_file(results / name):
                raise ValueError(f"scoring input digest mismatch: {name}")
    if set(study["trials"]) != set(TRIAL_GRID) or study["selected"] not in TRIAL_GRID:
        raise ValueError("the study does not contain every preregistered trial")
    return study["selected"]


def score(pack_path: Path, data_path: Path, results: Path, registration: Path) -> None:
    selected = validate_results(results, data_path)
    pack = open_pack(pack_path, pack_path.name)
    data = load_payload(data_path / "equity.npz")
    canonical = load_daily(pack)
    if not np.array_equal(canonical["equity_dates"], data["dates"]):
        raise ValueError("GPU and canonical calendars disagree")
    roster = (*STOCKS, HEDGE)
    symbols = [symbol for symbol in roster if symbol in data["daily_symbols"]]

    env = {**os.environ, "BAYN_ALPHA25_RUN": str(results.resolve()), "BAYN_ALPHA25_DATA": str(data_path.resolve())}
    subprocess.run(
        [
            "bayn-playground",
            "evaluate",
            "--pack",
            pack_path,
            "--strategy",
            Path(__file__).with_name("alpha25_strategy.py"),
            "--selected",
            selected,
            "--experiment-id",
            "ALPHA-25",
            "--hypothesis",
            HYPOTHESIS,
            "--cpcv-test-groups",
            "3",
            "--phase-period",
            str(HOLD),
            "--output",
            results / "canonical.json",
            "--symbols",
            *symbols,
        ],
        check=True,
        cwd=ROOT,
        env=env,
    )
    with np.load(results / "folds.npz", allow_pickle=False) as paths:
        if list(paths["names"]) != list(TRIAL_GRID) or not np.array_equal(paths["dates"], data["dates"]):
            raise ValueError("recursive-discovery paths do not bind the registered roster and calendar")
        returns = paths["net5"]
    if returns.shape != (len(TRIAL_GRID), len(data["dates"])) or not np.isfinite(returns).all():
        raise ValueError("invalid development return paths")

    registered = json.loads((registration / "cohort.json").read_bytes())["cohort"]
    bound = json.loads((registration / "registration.json").read_bytes())
    if registered["memberIds"] != list(TRIAL_GRID):
        raise ValueError("recursive discovery cohort omits a trial")
    # First development year only; take the smallest median quoted daily notional in each candidate roster.
    candidates = [list(data["symbols"]).index(s) for s in roster]
    dol = np.nansum(data["volume"][:252, candidates].clip(min=0) * data["close"][:252, candidates], axis=-1)
    adv = dict(zip(roster, np.median(dol, axis=0).tolist(), strict=True))
    base = canonical["baseline"]
    folder = results / "formal"
    folder.mkdir(mode=0o700)
    package = Path(__file__).resolve().parents[1]
    source = hashlib.sha256()
    for name in (
        "experiments/alpha25_data.py",
        "experiments/alpha25_gpu.py",
        "experiments/alpha25_replay.py",
        "kernels/intraday_loggrowth_ops.py",
        "models/intraday_deep_loggrowth.py",
    ):
        source.update(bytes.fromhex(sha256_file(package / name)))
    born = now()
    for (name, (track, architecture, subset)), series in zip(TRIAL_GRID.items(), returns, strict=True):
        universe = [s for s in roster if s not in EXCLUSIONS[subset] and (track == "B" or s != HEDGE)]
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": name,
            "cohortId": registered["cohortId"],
            "cohortDigest": bound["cohortDigest"],
            "generation": 1,
            "family": "intraday-loggrowth",
            "universe": universe,
            "parameters": {
                "architecture": architecture,
                "track": track,
                "holdingsSessions": 1 if track == "B" else HOLD,
                "rollingFitSessions": WINDOW,
                "refitEverySessions": REFIT,
                "varianceShareCapBps": int(MAX_VARIANCE_SHARE * 10_000),
                "strategySourceSha256": source.hexdigest(),
                "packSha256": pack.sha256,
            },
            # Input already pays the historical 5 bp traded-notional fee. This is a separate capacity stress.
            "oneWaySlippageBps": 0.5,
            "impactCoeffBps": 10,
            "targetAumUsd": 100_000,
            "referenceAdvUsd": min(adv[s] for s in universe),
            "cohortAlphaNumerator": registered["alphaNumerator"],
            "cohortAlphaDenominator": registered["alphaDenominator"],
            "bornAt": born,
        }
        path = folder / f"{name}.input.json"
        save(
            path,
            {
                "manifest": manifest,
                "registeredCohort": registered,
                "candidateReturns": series.tolist(),
                "familyReturnMatrix": returns.tolist(),
                "incumbentSleeveReturns": base.T.tolist(),
                "incumbentPortfolioReturns": base.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(TRIAL_GRID),
                "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
            },
        )
        response = subprocess.check_output([*CLI, path, "--registry", registration / "registry.json"], cwd=ROOT)
        checked = json.loads(response)
        if checked["grantsLiveCapitalAuthority"] is not False or checked["cpcvPbo"]["splitCount"] != 20:
            raise ValueError("unexpected recursive discovery result")
        save(folder / f"{name}.json", checked)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    command = parser.add_subparsers(dest="command", required=True)
    prep = command.add_parser("register")
    prep.add_argument("--registration", type=Path, required=True)
    final = command.add_parser("score")
    for flag in ("pack", "data", "results", "registration"):
        final.add_argument(f"--{flag}", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "register":
        args.registration.mkdir(mode=0o700)
        register(args.registration)
    else:
        score(args.pack.resolve(), args.data.resolve(), args.results.resolve(), args.registration.resolve())


if __name__ == "__main__":
    main()
