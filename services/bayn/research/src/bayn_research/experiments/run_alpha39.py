"""Register an ALPHA-39 checkout, replay both formal gates and publish verified private artifacts."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import subprocess
import zipfile
from datetime import datetime, timedelta
from decimal import Decimal, localcontext
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np

from bayn_research.data.alpha28 import file_sha
from bayn_research.data.alpha39 import CANONICAL_DEV_CUTOFF, Panel, json_bytes, read_pack
from bayn_research.experiments.alpha39_protocol import COSTS, EXPERIMENT, PHASES, PRIMARY, TRIALS, trial_id
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.layout import EXPERIMENTS_DIR, archived_revision, committed_study_bytes
from bayn_research.playground.dev_pack import ROOT
from bayn_research.playground.store import _UPLOAD_RECEIPT, upload_receipt
from bayn_research.validation.portfolio import OpeningReplay, performance

REPO = ROOT.parents[2]
REGISTRY = EXPERIMENTS_DIR / "studies" / "alpha39" / "cohort.json"
PREREGISTRATION = EXPERIMENTS_DIR / "studies" / "alpha39" / "preregistration.md"
INCUMBENTS = ("B0", "Macro V3")


def _git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=REPO)


def _json(path: Path, data: dict) -> None:
    with path.open("xb") as out:
        out.write(json_bytes(data) + b"\n")


def _write_worker_archive(commit: str, source: Path) -> None:
    source_entry = (ROOT / "src").relative_to(REPO)
    with source.open("xb") as worker:
        # Preserve the checkout depth used to resolve the canonical evaluator's sibling paths.
        worker.write(
            _git(
                "archive",
                "--format=zip",
                "--prefix=src/lab/services/bayn/research/src/",
                f"{commit}:{source_entry}",
                "bayn_research",
            )
        )
    with zipfile.ZipFile(source, "a") as archive:
        archive.writestr(
            zipfile.ZipInfo("src/sitecustomize.py"),
            "from pathlib import Path\nimport sys\n"
            "sys.path.insert(0, str(Path(__file__).parent / 'lab/services/bayn/research/src'))\n",
        )


def stage(work: Path) -> dict:
    """Seal committed source and verified input hashes before transmitting data or reading any score."""
    pack = work / "study.zip"
    digest = file_sha(pack)
    read_pack(pack, digest)
    commit = _git("rev-parse", "HEAD").decode().strip()
    for path in (REGISTRY, PREREGISTRATION):
        if committed_study_bytes(archived_revision(), path) != path.read_bytes():
            raise ValueError(f"ALPHA-39 requires the committed preregistration: {path.name}")
    source_entry = (ROOT / "src").relative_to(REPO)
    if _git("status", "--porcelain", "--", str(source_entry)):
        raise ValueError("commit ALPHA-39 source changes before staging")
    source = work / "worker.zip"
    _write_worker_archive(commit, source)
    record = {
        "commit": commit,
        "source_sha256": file_sha(source),
        "input_sha256": digest,
        "preregistration_sha256": file_sha(PREREGISTRATION),
        "cohort_registry_sha256": file_sha(REGISTRY),
    }
    pending = work / "launch.pending"
    _json(pending, record)
    pending.rename(work / "launch.json")
    return record


def _shadow_request(
    panel: Panel, selected: np.ndarray, first: int, *, include: bool, experiment=EXPERIMENT, carry=None
) -> dict:
    ids = (*INCUMBENTS, experiment)
    owners = (["B0SLEEVE"], ["MACROV3SLEEVE"], panel.symbols.tolist())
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
                "ownedSymbols": names,
                "initialScoreMicros": "1000000",
                "maxWeightMicros": str(cap),
            }
            for name, names, cap in zip(ids, owners, (500_000, 500_000, 25_000), strict=True)
        ],
    }
    incumbents = [
        action
        for sleeve in INCUMBENTS
        for action in (
            {"_tag": "ApplyEvidence", "sleeveId": sleeve, "evidenceGen": 0},
            {"_tag": "QualifyPaper", "sleeveId": sleeve},
            {"_tag": "PromoteShadow", "sleeveId": sleeve, "killEpoch": 0},
        )
    ]
    streams = np.rint(np.column_stack((panel.baseline, selected)) * 1_000_000).astype(np.int64)
    index = np.rint(panel.baseline.mean(axis=1) * 1_000_000).astype(np.int64)
    residual = (
        np.zeros(len(panel.dates), dtype=np.int64) if carry is None else np.rint(carry * 1_000_000).astype(np.int64)
    )
    sessions = []
    for i, (day, values) in enumerate(zip(panel.dates, streams, strict=True)):
        actions = incumbents if i == 0 else []
        if include and i == first:
            actions = [{"_tag": "AuthorizeMicroExperiment", "sleeveId": experiment, "killEpoch": 0}]
        sessions.append(
            {
                "sessionDate": day,
                "marketAvailable": True,
                "carryReturnMicros": str(residual[i]),
                "realizedCostMicros": "0",
                "actions": actions,
                "observations": [
                    {
                        "sleeveId": name,
                        "returnMicros": str(v),
                        "decayDiffMicros": str(v - index[i] if name == experiment else v),
                        "manifestGen": 0,
                        "hasPendingExposure": False,
                    }
                    for name, v in zip(ids, values, strict=True)
                ],
            }
        )
    return {"schemaVersion": "bayn.shadow-compounding-replay.v1", "config": config, "sessions": sessions}


def _bun(tool: str, output: Path, *args: Path | str) -> dict:
    payload = subprocess.check_output(["bun", "--no-install", str(ROOT.parent / "tools" / tool), *map(str, args)])
    result = json.loads(payload)
    if result["grantsLiveCapitalAuthority"] is not False:
        raise ValueError("Formal research results must never grant capital authority")
    with output.open("xb") as stream:
        stream.write(payload)
    return result


def _comparison(control: dict, treated: dict, dates: np.ndarray, first: int, *, experiment=EXPERIMENT) -> dict:
    before, after = (r["snapshots"] for r in (control, treated))
    if any([row["sessionDate"] for row in scenario] != dates.tolist() for scenario in (before, after)):
        raise ValueError("formal shadow calendars differ")
    if before[:first] != after[:first]:
        raise ValueError("shadow counterfactual changed before candidate admission")
    a, b = (Decimal(s[-1]["closingWealthMicros"]) for s in (before, after))
    allocation = [
        sum(int(s["weightMicros"]) for s in row["openingPlan"]["sleeveWeights"] if s["sleeveId"] == experiment)
        for row in after
    ]
    if min(a, b) <= 0 or not 0 < max(allocation) <= 25_000:
        raise ValueError("shadow replay did not allocate to the candidate within its cap")
    with localcontext() as ctx:
        ctx.prec = 40
        marginal = (b / a).ln()
    return {
        "wealth_micros_control": str(a),
        "wealth_micros_treatment": str(b),
        "exact_wealth_ratio": f"{b}/{a}",
        "exact_marginal_log_growth": str(marginal),
        "max_allocation_micros": max(allocation),
        "allocation_sessions": sum(w > 0 for w in allocation),
    }


def _formal_packet(work: Path):
    cuda = work / "cuda"
    transport = json.loads((cuda / "transport.json").read_bytes())
    registration = json.loads((work / "launch.json").read_bytes())
    for name, receipt in transport["artifacts"].items():
        if Path(name).name != name or file_sha(cuda / name) != receipt["sha256"]:
            raise ValueError(f"missing or changed transport artifact: {name}")
    if (
        transport["runtimes_after_cleanup"] != []
        or not transport["session_deleted"]
        or not transport["runtime_deleted"]
        or transport["git_commit"] != registration["commit"]
    ):
        raise ValueError("formal evidence requires verified Colab identity and cleanup")
    panel = read_pack(work / "study.zip", registration["input_sha256"])
    canonical = json.loads((cuda / "canonical.json").read_bytes())
    gpu = json.loads((cuda / "gpu.json").read_bytes())
    if (
        gpu["input_sha256"] != panel.digest
        or canonical["preregistration"]["pack_sha256"] != panel.digest
        or gpu["git_commit"] != registration["commit"]
        or canonical["git_commit"] != registration["commit"]
        or not canonical["dev_gates"]["causality"]
        or not gpu["checkpoint"]["bitwise"]
        or gpu["checkpoint"]["sha256"] != file_sha(cuda / "checkpoint.npz")
        or gpu["sealed_looks"] != 0
        or gpu["phase_count"] != PHASES
        or gpu["bootstrap"]["draws"] != 20_000
    ):
        raise ValueError("canonical and GPU evidence is inconsistent with ALPHA-39")
    with np.load(cuda / "family.npz", allow_pickle=False) as file:
        arrays = dict(file)
    ids = [trial_id(t) for t in TRIALS]
    if (
        not np.array_equal(arrays["dates"], panel.dates)
        or arrays["families"].tolist() != ids
        or arrays["family_0bp"].shape != (len(TRIALS), len(panel.dates))
        or arrays["primary_costs"].shape != (len(COSTS), len(panel.dates))
        or any(not np.isfinite(arrays[k]).all() or (arrays[k] <= -1).any() for k in ("family_0bp", "primary_costs"))
    ):
        raise ValueError("unexpected GPU trial family or return paths")
    return panel, canonical, gpu, arrays, ids, registration


def formal(work: Path) -> dict:
    panel, canonical, gpu, arrays, ids, registration = _formal_packet(work)
    registry_bytes = committed_study_bytes(archived_revision(), REGISTRY, repo_root=REPO)
    if registry_bytes != REGISTRY.read_bytes():
        raise ValueError("formal cohort no longer matches the scored source")
    (record,) = json.loads(registry_bytes)["records"]
    born = datetime.fromisoformat(record["committedAt"]) + timedelta(milliseconds=1)
    selected = ids.index(trial_id(PRIMARY))
    replay = OpeningReplay(panel.dates, panel.bars)
    mask = arrays["review"]
    aims = np.zeros(panel.bars.shape[:2])
    aims[mask] = arrays["targets"]
    verified = replay.run(
        aims,
        COSTS,
        annual_borrow=0.005,
        long_only=None,
        rebalance_mask=mask,
        defer_unquoted=True,
        record_order_units=True,
    )
    np.testing.assert_allclose(verified.returns, arrays["primary_costs"], rtol=1e-9, atol=2e-12)
    np.testing.assert_allclose(
        verified.turnover[COSTS.index(0)], arrays["daily_turnover"][selected], rtol=1e-9, atol=2e-12
    )
    for bp, returns in zip(COSTS, verified.returns, strict=True):
        stats = performance(returns, 252)
        for metric in ("sharpe", "cagr", "maxDrawdown"):
            if stats[metric] is None or abs(stats[metric] - canonical["cost_surface"][str(bp)][metric]) > 1e-9:
                raise ValueError("formal input disagrees with the canonical primary")
    units = verified.order_units[COSTS.index(5)]
    inventory = units.cumsum(axis=0)
    prior = np.vstack((np.zeros_like(inventory[:1]), inventory[:-1]))
    increased = (np.abs(inventory) > np.abs(prior) + 1e-12) | (inventory * prior < -1e-24)
    dollars = np.nan_to_num(panel.bars[..., 4] * panel.bars[..., 5], nan=0.0)
    adv = np.lib.stride_tricks.sliding_window_view(dollars, 20, axis=0)[:-1].mean(-1)[increased[20:]]
    if increased[:20].any() or not len(adv) or not np.isfinite(adv).all() or adv.min() <= 0:
        raise ValueError("risk-increasing execution without observed prior ADV")
    request = {
        "manifest": {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": EXPERIMENT,
            "evaluationMode": "retrospective-only",
            "cohortId": record["cohortId"],
            "cohortDigest": record["cohortDigest"],
            "generation": 1,
            "family": "fundamental-xbrl",
            "universe": panel.symbols.tolist(),
            "parameters": {
                "lookbackSessions": 126,
                "bandMultiplierBps": 10_000,
                "rebalanceDeadbandBps": 50,
                "stopAtrMultipleBps": 10_000,
                "collarFloorBps": 1,
                "collarCapBps": 1_000,
                "volTargetBps": 900,
            },
            "oneWaySlippageBps": 5,
            "impactCoeffBps": 10,
            "targetAumUsd": 250_000,
            "referenceAdvUsd": float(adv.min()),
            "cohortAlphaNumerator": record["cohort"]["alphaNumerator"],
            "cohortAlphaDenominator": record["cohort"]["alphaDenominator"],
            "bornAt": born.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        },
        "registeredCohort": record["cohort"],
        **discovery_paths(arrays["family_0bp"], arrays["daily_turnover"], selected),
        "incumbentSleeveReturns": panel.baseline.T.tolist(),
        "incumbentPortfolioReturns": panel.baseline.mean(1).tolist(),
        "totalTrialsEvaluated": len(TRIALS),
        "cpcvDesign": {"testGroups": 3, "purgeBars": 20, "embargoBars": 5},
    }
    out = work / "formal"
    out.mkdir(mode=0o700)
    selected5 = verified.returns[COSTS.index(5)]
    active = int(np.flatnonzero((units != 0).any(axis=1))[0])
    with TemporaryDirectory(prefix="bayn-alpha39-formal-") as scratch:
        inp = Path(scratch) / "input.json"
        _json(inp, request)
        result = _bun("run-recursive-discovery.ts", out / "recursive.json", inp, "--registry", REGISTRY)
        shadow = []
        for tag, include in (("control", False), ("with-alpha39", True)):
            inp = Path(scratch) / f"{tag}.json"
            _json(inp, _shadow_request(panel, selected5, active, include=include))
            shadow.append(_bun("run-meta-allocator-shadow.ts", out / f"shadow-{tag}.json", "--input", inp))
    diag = {
        **_comparison(*shadow, panel.dates, active),
        "first_actionable_session": str(panel.dates[active]),
        "ref_adv_usd": float(adv.min()),
        "recursive_verdict": result["verdict"],
        "source_sha256": registration["source_sha256"],
        "pack_sha256": panel.digest,
        "canonical_sha256": file_sha(work / "cuda" / "canonical.json"),
        "checkpoint_sha256": gpu["checkpoint"]["sha256"],
        "max_date": CANONICAL_DEV_CUTOFF,
        "sealed_looks": 0,
    }
    _json(out / "diagnostics.json", diag)
    return diag


def publish(work: Path) -> dict:
    cuda, formal = work / "cuda", work / "formal"
    _formal_packet(work)
    results = {
        "canonical.json": upload_receipt(cuda / "canonical.json", EXPERIMENT),
        "gpu.json": upload_receipt(cuda / "gpu.json", EXPERIMENT),
    }
    for path in (
        *(cuda / name for name in ("gpu.json", "transport.json", "encoding.json", "checkpoint.npz", "family.npz")),
        *(
            formal / name
            for name in ("recursive.json", "shadow-control.json", "shadow-with-alpha39.json", "diagnostics.json")
        ),
    ):
        raw = path.read_bytes()
        suffix = ".npz" if path.suffix == ".npz" else ".json.gz"
        payload = raw if path.suffix == ".npz" else gzip.compress(raw, mtime=0)
        sha = hashlib.sha256(payload).hexdigest()
        key = f"bayn-research-experiments/alpha39/{sha}{suffix}"
        subprocess.run(
            ["bun", "--no-install", "-e", _UPLOAD_RECEIPT, "--", key, sha], input=payload, timeout=60, check=True
        )
        results[f"private/{path.name}"] = f"s3://agents-artifacts/{key}"
    _json(work / "artifacts.json", results)
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("stage", "formal", "publish"))
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    result = {"stage": stage, "formal": formal, "publish": publish}[args.command](args.work)
    print(json_bytes(result).decode())


if __name__ == "__main__":
    main()
