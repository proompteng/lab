"""Score the frozen ALPHA-25 roster through the canonical playground and recursive discovery."""

from __future__ import annotations

import argparse
import json
import subprocess
from datetime import UTC, datetime
from pathlib import Path

from bayn_research.models.intraday_deep_loggrowth import TRIAL_GRID
from bayn_research.playground.dev_pack import sha256_file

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
    del pack_path, data_path, results, registration
    raise RuntimeError(
        "ALPHA-25 score requires the retired 2-column Macro V3 bayn.playground.dev-pack.v1 archive; "
        "reproduce from the git revision recorded in its receipt."
    )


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
