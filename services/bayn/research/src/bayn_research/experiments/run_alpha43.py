"""Bind inputs, replay formal Bayn comparisons, and publish verified ALPHA-43 artifacts."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import subprocess
from dataclasses import replace
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np

from bayn_research.data.alpha28 import file_sha
from bayn_research.data.alpha39 import json_bytes
from bayn_research.data.alpha43 import load
from bayn_research.experiments.alpha43_colab import ARTIFACTS
from bayn_research.experiments.alpha43_protocol import (
    COSTS,
    EMBARGO,
    EVAL_START,
    EXPERIMENT,
    PRIMARY,
    PURGE,
    TRIALS,
    encoder_precision,
)
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.layout import EXPERIMENTS_DIR, archived_revision, committed_study_bytes
from bayn_research.experiments.run_alpha39 import (
    REPO,
    ROOT,
    _bun,
    _comparison,
    _git,
    _json,
    _shadow_request,
    _write_worker_archive,
)
from bayn_research.playground.store import _UPLOAD_RECEIPT, upload_receipt
from bayn_research.validation.portfolio import OpeningReplay

REGISTRY = EXPERIMENTS_DIR / "studies/alpha43/cohort.json"
PREREGISTRATION = EXPERIMENTS_DIR / "studies/alpha43/preregistration.md"


def stage(work: Path) -> dict:
    paths = {name: file_sha(work / name) for name in ("study.zip", "alpha43.npz")}
    load(work / "study.zip", paths["study.zip"], work / "alpha43.npz", paths["alpha43.npz"])
    commit = _git("rev-parse", "HEAD").decode().strip()
    for path in (PREREGISTRATION, REGISTRY):
        if committed_study_bytes(archived_revision(), path) != path.read_bytes():
            raise ValueError(f"commit the ALPHA-43 {path.name} before scoring")
    source = ROOT.relative_to(REPO) / "src"
    if _git("status", "--porcelain", "--", str(source)):
        raise ValueError("commit research source changes before staging")
    worker = work / "worker.zip"
    _write_worker_archive(commit, worker)
    paths["worker.zip"] = file_sha(worker)
    record = {
        "commit": commit,
        "inputs": paths,
        "pack_sha256": hashlib.sha256(
            json_bytes({name: paths[name] for name in ("study.zip", "alpha43.npz")})
        ).hexdigest(),
        "preregistration_sha256": file_sha(PREREGISTRATION),
        "cohort_registry_sha256": file_sha(REGISTRY),
    }
    _json(work / "launch.json", record)
    return record


def _readback(work: Path):
    launch = json.loads((work / "launch.json").read_bytes())
    cuda = work / "cuda"
    evidence = json.loads((cuda / "transport.json").read_bytes())
    precision = encoder_precision(evidence["runtime_spec"]["accelerator"], evidence["device"]["native_bf16"])
    if (
        evidence["commit"] != launch["commit"]
        or evidence["inputs"] != launch["inputs"]
        or evidence["pack_sha256"] != launch["pack_sha256"]
        or evidence["runtimes_after_cleanup"] != []
        or evidence["lease_minutes"] != 60
        or not (evidence["session_deleted"] and evidence["runtime_deleted"])
        or precision is None
        or evidence["encoder_precision"] != precision
        or set(evidence["artifacts"]) != set(ARTIFACTS)
    ):
        raise ValueError("transport evidence is not bound to the cleaned up ALPHA-43 lease")
    for name in ARTIFACTS:
        part = evidence["artifacts"][name]
        if part["bytes"] != (cuda / name).stat().st_size or part["sha256"] != file_sha(cuda / name):
            raise ValueError(f"unverified Colab artifact: {name}")
    canonical = json.loads((cuda / "canonical.json").read_bytes())
    gpu = json.loads((cuda / "gpu.json").read_bytes())
    encoding = json.loads((cuda / "encoding.json").read_bytes())
    if (
        canonical["git_commit"] != launch["commit"]
        or gpu["commit"] != launch["commit"]
        or canonical["preregistration"]["pack_sha256"] != launch["pack_sha256"]
        or gpu["study_sha256"] != launch["inputs"]["study.zip"]
        or gpu["supplement_sha256"] != launch["inputs"]["alpha43.npz"]
        or gpu["device"] != evidence["device"]["name"]
        or gpu["encoder_precision"] != precision
        or canonical["alpha43"]["encoder_precision"] != precision
        or encoding["encoder_precision"] != precision
        or len(encoding["models"]) != 2
        or {m["dtype"] for m in encoding["models"].values()} != {f"torch.{precision}"}
        or canonical["alpha43"]["checkpoint_sha256"] != file_sha(cuda / "checkpoint.npz")
        or gpu["checkpoint_sha256"] != file_sha(cuda / "checkpoint.npz")
        or gpu["encoding_sha256"] != file_sha(cuda / "encoding.json")
        or gpu["sealed_looks"] != 0
        or gpu["crypto_assets"] != 0
        or gpu["bootstrap"]["draws"] != 20_000
        or gpu["cpcv"]["folds"] != 20
        or not gpu["cpcv"]["complete_folds"]
        or not canonical["dev_gates"]["causality"]
        or not gpu["bitwise_filing_accounting_spy_prefix_for_all_arms"]
        or any(t["offsets"] != t["active_offsets"] for t in gpu["trials"])
        or [t["arm"] for t in gpu["trials"]] != [a.name for a in TRIALS]
    ):
        raise ValueError("canonical and GPU evidence is not a complete preregistered family")
    return launch, canonical


def formal(work: Path) -> dict:
    launch, canonical = _readback(work)
    if (
        file_sha(REGISTRY) != launch["cohort_registry_sha256"]
        or file_sha(PREREGISTRATION) != launch["preregistration_sha256"]
    ):
        raise ValueError("formal cohort or documentation differs from the scored revision")
    inputs = load(
        work / "study.zip", launch["inputs"]["study.zip"], work / "alpha43.npz", launch["inputs"]["alpha43.npz"]
    )
    panel = inputs.panel
    window = slice(EVAL_START, None)
    dates, bars, baseline = panel.dates[window], panel.bars[window], panel.baseline[window]
    with np.load(work / "cuda/checkpoint.npz", allow_pickle=False) as file:
        arrays = dict(file)
    ids = [arm.name for arm in TRIALS]
    if (
        not np.array_equal(arrays["dates"], dates)
        or arrays["ids"].tolist() != ids
        or arrays["family_0bp"].shape != (len(ids), len(dates))
        or arrays["primary_costs"].shape != (len(COSTS), len(dates))
        or not np.isfinite(arrays["family_0bp"]).all()
        or (arrays["family_0bp"] <= -1).any()
    ):
        raise ValueError("checkpoint does not carry all registered trials on the evaluated calendar")
    mask = arrays["review"]
    weights = np.zeros(bars.shape[:2])
    weights[mask] = arrays["targets"]
    replay = OpeningReplay(dates, bars).run(
        weights,
        COSTS,
        annual_borrow=0.005,
        long_only=None,
        rebalance_mask=mask,
        defer_unquoted=True,
        record_order_units=True,
    )
    np.testing.assert_allclose(replay.returns, arrays["primary_costs"], rtol=1e-9, atol=2e-12)
    primary = ids.index(PRIMARY.name)
    np.testing.assert_allclose(replay.returns[COSTS.index(0)], arrays["family_0bp"][primary], rtol=1e-9, atol=2e-12)
    np.testing.assert_allclose(
        replay.turnover[COSTS.index(0)], arrays["daily_turnover"][primary], rtol=1e-9, atol=2e-12
    )
    units = replay.order_units[COSTS.index(5)]
    shares = units.cumsum(axis=0)
    prev = np.vstack((np.zeros_like(shares[:1]), shares[:-1]))
    increased = (np.abs(shares) > np.abs(prev) + 1e-12) | (shares * prev < -1e-24)
    daily_dollars = np.nan_to_num(panel.bars[..., 4] * panel.bars[..., 5], nan=0.0)
    observed_adv = np.lib.stride_tricks.sliding_window_view(daily_dollars, 20, axis=0).mean(-1)
    adv = observed_adv[EVAL_START - 20 : len(panel.dates) - 20][increased]
    if not len(adv) or not np.isfinite(adv).all() or adv.min() <= 0:
        raise ValueError("risk-increasing orders require observed trailing ADV")
    (registered,) = json.loads(REGISTRY.read_bytes())["records"]
    born = datetime.fromisoformat(registered["committedAt"]) + timedelta(milliseconds=1)
    request = {
        "manifest": {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": EXPERIMENT,
            "evaluationMode": "retrospective-only",
            "cohortId": registered["cohortId"],
            "cohortDigest": registered["cohortDigest"],
            "generation": 1,
            "family": "fundamental-xbrl",
            "universe": panel.symbols.tolist(),
            "parameters": {
                "lookbackSessions": 126,
                "bandMultiplierBps": 15_000,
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
            "cohortAlphaNumerator": registered["cohort"]["alphaNumerator"],
            "cohortAlphaDenominator": registered["cohort"]["alphaDenominator"],
            "bornAt": born.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        },
        "registeredCohort": registered["cohort"],
        **discovery_paths(arrays["family_0bp"], arrays["daily_turnover"], primary),
        "incumbentSleeveReturns": baseline.T.tolist(),
        "incumbentPortfolioReturns": baseline.mean(1).tolist(),
        "totalTrialsEvaluated": len(ids),
        "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
    }
    out = work / "formal"
    out.mkdir(mode=0o700)
    first = int(np.flatnonzero((units != 0).any(axis=1))[0])
    traded_panel = replace(panel, dates=dates, bars=bars, baseline=baseline)
    with TemporaryDirectory(prefix="formal-inputs-", dir=work) as scratch:
        scratch = Path(scratch)
        inp = scratch / "recursive.json"
        _json(inp, request)
        discovery = _bun("run-recursive-discovery.ts", out / "recursive.json", inp, "--registry", REGISTRY)
        replays = []
        for label, include in (("control", False), ("with-alpha43", True)):
            inp = scratch / (label + ".json")
            _json(
                inp,
                _shadow_request(
                    traded_panel,
                    replay.returns[COSTS.index(5)],
                    first,
                    include=include,
                    carry=inputs.carry[window],
                    experiment=EXPERIMENT,
                ),
            )
            replays.append(_bun("run-meta-allocator-shadow.ts", out / f"shadow-{label}.json", "--input", inp))
    result = {
        **_comparison(*replays, dates, first, experiment=EXPERIMENT),
        "first_trade": str(dates[first]),
        "adv_usd_min": float(adv.min()),
        "recursive_verdict": discovery["verdict"],
        "canonical_preregistration_sha256": canonical["preregistration_sha256"],
        "commit": launch["commit"],
        "sealed_looks": 0,
        "authority": "OBSERVE",
    }
    _json(out / "comparison.json", result)
    return result


def publish(work: Path) -> dict:
    _readback(work)
    cuda, formal = work / "cuda", work / "formal"
    artifacts = {"canonical.json": upload_receipt(cuda / "canonical.json", EXPERIMENT)}
    for path in (
        *(cuda / name for name in ("encoding.json", "checkpoint.npz", "gpu.json", "transport.json")),
        *(
            formal / name
            for name in ("recursive.json", "shadow-control.json", "shadow-with-alpha43.json", "comparison.json")
        ),
        work / "launch.json",
        work / "inputs.json",
    ):
        raw = path.read_bytes()
        binary = path.suffix == ".npz"
        payload = raw if binary else gzip.compress(raw, mtime=0)
        digest = hashlib.sha256(payload).hexdigest()
        key = f"bayn-research-experiments/alpha43/{digest}{'.npz' if binary else '.json.gz'}"
        subprocess.run(
            ["bun", "--no-install", "-e", _UPLOAD_RECEIPT, "--", key, digest],
            input=payload,
            check=True,
            timeout=60,
        )
        artifacts[path.name] = f"s3://agents-artifacts/{key}"
    _json(work / "artifacts.json", artifacts)
    return artifacts


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("stage", "formal", "publish"))
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    print(json_bytes({"stage": stage, "formal": formal, "publish": publish}[args.command](args.work)).decode())
