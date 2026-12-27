"""Bind the CUDA evidence and run Bayn's formal dev-only discovery and shadow tools."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import zipfile
from datetime import UTC, datetime, timedelta
from decimal import Decimal, localcontext
from pathlib import Path

import numpy as np

from bayn_research.data.alpha37 import DEV_END, SESSIONS, STOCKS, Panel, load_panel
from bayn_research.experiments.alpha37_colab import SPECS
from bayn_research.experiments.alpha37_fit import FIRST_REFIT
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.layout import archived_repo_path, archived_revision
from bayn_research.experiments.run_alpha37 import PROTOCOL, _git, _json
from bayn_research.models.alpha37_sdf_gan_kelly import EMBARGO, GRID, PRIMARY, PURGE, SEEDS
from bayn_research.playground.dev_pack import ROOT, sha256_file
from bayn_research.playground.store import upload_receipt
from bayn_research.validation.portfolio import performance

EXPERIMENT = "ALPHA-37"
FORMAL_TOOLS = ROOT.parent / "tools"
INCUMBENTS = ("B0", "Macro V3")
CAP = 25_000
SCALE = 1_000_000
LABELS = [trial.label for trial in GRID]
FEES = (5, 10)


def _tool(name: str, *args) -> dict:
    return json.loads(subprocess.check_output(["bun", "--no-install", str(FORMAL_TOOLS / name), *args], cwd=ROOT))


def register(directory: Path) -> dict:
    request = directory / "cohort.json"
    _json(
        request,
        {
            "cohort": {
                "cohortId": "alpha37-retrospective-v1",
                "memberIds": LABELS,
                "alphaNumerator": 1,
                "alphaDenominator": 40,
            },
            "committedAt": datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "lifetimeAlphaNumerator": 1,
            "lifetimeAlphaDenominator": 40,
        },
    )
    return _tool("run-recursive-discovery.ts", "--register-cohort", request, directory / "registry.json")


def discovery(
    directory: Path, registry: Path, panel: Panel, family: np.ndarray, turnover: np.ndarray, binding: dict
) -> dict:
    (record,) = json.loads(registry.read_bytes())["records"]
    cohort = record["cohort"]
    if cohort["memberIds"] != LABELS:
        raise ValueError("formal discovery requires the entire registered ALPHA-37 grid")
    born = datetime.fromisoformat(record["committedAt"]) + timedelta(milliseconds=1)
    parameters = {
        "objective": "sdf_gan_kelly",
        "strategySourceSha256": hashlib.sha256(
            json.dumps(binding["source_sha256"], sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest(),
        "packSha256": binding["pack_sha256"],
        "tensorSha256": binding["panel_sha256"],
        "trainFeeBps": PRIMARY.fee_bp,
        "rebalanceSessions": PRIMARY.cadence,
        "seedCount": len(SEEDS),
    }
    manifest = {
        "schemaVersion": "bayn.recursive-candidate-manifest.v1",
        "candidateId": PRIMARY.label,
        "cohortId": cohort["cohortId"],
        "cohortDigest": record["cohortDigest"],
        "generation": 1,
        "evaluationMode": "retrospective-only",
        "family": "equity-sdf-gan-kelly",
        "universe": list(panel.symbols),
        "parameters": parameters,
        "oneWaySlippageBps": 5,
        "impactCoeffBps": 10,
        "targetAumUsd": 250_000,
        "referenceAdvUsd": 50_000_000,
        "cohortAlphaNumerator": cohort["alphaNumerator"],
        "cohortAlphaDenominator": cohort["alphaDenominator"],
        "bornAt": born.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }
    request = directory / "recursive-input.json"
    _json(
        request,
        {
            "manifest": manifest,
            "registeredCohort": cohort,
            **discovery_paths(family, turnover, GRID.index(PRIMARY)),
            "incumbentSleeveReturns": panel.baseline.T.tolist(),
            "incumbentPortfolioReturns": panel.baseline.mean(1).tolist(),
            "totalTrialsEvaluated": len(GRID),
            "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
        },
    )
    result = _tool("run-recursive-discovery.ts", request, "--registry", registry)
    if result.get("grantsLiveCapitalAuthority") is not False:
        raise ValueError("recursive discovery must not grant authority")
    _json(directory / "recursive-discovery.json", result)
    return result


def _shadow_input(panel: Panel, net: np.ndarray, admission: int | None) -> dict:
    ids = (*INCUMBENTS, EXPERIMENT)
    # B0 and Macro V3 share actual instruments. The research comparison uses
    # disjoint virtual sleeve ownership IDs, not a deployable inventory.
    ownership = (("B0SLEEVE",), ("MACROV3SLEEVE",), panel.symbols)
    config = {
        "initialWealthMicros": "100000000000",
        "initialPeakMicros": "100000000000",
        "maxDrawdownMicros": "150000",
        "maxStepLossMicros": "50000",
        "maxLeverageMicros": "1000000",
        "maxStepCostMicros": "1000000",
        "aggregateExperimentCapMicros": str(CAP),
        "shadowMicroCapMicros": str(CAP),
        "floorScoreMicros": "100000",
        "learningRateMicros": "500000",
        "decay": {"returnBoundMicros": "100000", "betMicros": "2000000", "thresholdMultiplier": "2"},
        "sleeves": [
            {
                "sleeveId": name,
                "manifestGen": 0,
                "ownedSymbols": list(owners),
                "initialScoreMicros": str(SCALE),
                "maxWeightMicros": str(cap),
            }
            for name, owners, cap in zip(ids, ownership, (500_000, 500_000, CAP), strict=True)
        ],
    }
    initial = [
        {"_tag": tag, "sleeveId": name, **fields}
        for name in INCUMBENTS
        for tag, fields in (
            ("ApplyEvidence", {"evidenceGen": 0}),
            ("QualifyPaper", {}),
            ("PromoteShadow", {"killEpoch": 0}),
        )
    ]
    streams = np.rint(np.column_stack((panel.baseline, net)) * SCALE).astype(np.int64)
    base = np.rint(panel.baseline.mean(1) * SCALE).astype(np.int64)
    sessions = []
    for t, day in enumerate(panel.dates):
        actions = list(initial) if t == 0 else []
        if t == admission:
            actions.append({"_tag": "AuthorizeMicroExperiment", "sleeveId": EXPERIMENT, "killEpoch": 0})
        # Identical cost- and calendar-aligned observations; only admission differs.
        sessions.append(
            {
                "sessionDate": str(day),
                "actions": actions,
                "marketAvailable": True,
                "carryReturnMicros": "0",
                "realizedCostMicros": "0",
                "observations": [
                    {
                        "sleeveId": key,
                        "returnMicros": str(value),
                        "decayDiffMicros": str(value if key in INCUMBENTS else value - base[t]),
                        "manifestGen": 0,
                        "hasPendingExposure": False,
                    }
                    for key, value in zip(ids, streams[t], strict=True)
                ],
            }
        )
    return {"schemaVersion": "bayn.shadow-compounding-replay.v1", "config": config, "sessions": sessions}


def shadow(directory: Path, panel: Panel, net: np.ndarray, fee: int, first: int) -> dict:
    results = []
    for label, admission in (("without", None), ("with", first)):
        path = directory / f"shadow-{fee}-{label}-input.json"
        _json(path, _shadow_input(panel, net, admission))
        report = _tool("run-meta-allocator-shadow.ts", "--input", path)
        if (
            report.get("grantsLiveCapitalAuthority") is not False
            or [row["sessionDate"] for row in report["snapshots"]] != panel.dates.tolist()
        ):
            raise ValueError("shadow report differs from the admitted development calendar")
        _json(directory / f"shadow-{fee}-{label}.json", report)
        results.append(report)
    control, admitted = (item["snapshots"] for item in results)
    for a, b in zip(control[:first], admitted[:first], strict=True):
        if a["openingPlan"] != b["openingPlan"] or a["closingWealthMicros"] != b["closingWealthMicros"]:
            raise ValueError("shadow paired replay differed before admission")
    candidate = [
        int(sleeve["weightMicros"])
        for row in admitted
        for sleeve in row["openingPlan"]["sleeveWeights"]
        if sleeve["sleeveId"] == EXPERIMENT
    ]
    w0, w1 = (Decimal(rows[-1]["closingWealthMicros"]) for rows in (control, admitted))
    if min(w0, w1) <= 0 or not candidate or not 0 < max(candidate) <= CAP:
        raise ValueError("shadow did not exercise a positive, properly capped candidate stake")
    with localcontext() as context:
        context.prec = 40
        log_lift = (w1 / w0).ln()
    return {
        "terminal_wealth_micros_without": str(w0),
        "terminal_wealth_micros_with": str(w1),
        "exact_wealth_ratio": f"{w1}/{w0}",
        "cumulative_log_growth_lift": str(log_lift),
        "annualized_log_growth_lift_bp": float(log_lift) * 252 / len(panel.dates) * 1e4,
        "max_candidate_weight_micros": max(candidate),
        "funded_candidate_sessions": sum(weight > 0 for weight in candidate),
    }


def _verify(directory: Path) -> tuple[Path, dict, dict, dict, Panel]:
    source = directory / "evidence.zip"
    transport = json.loads((directory / "transport.json").read_bytes())
    selected = transport["runtime_spec"]
    if (
        transport["runtimes_after_cleanup"] != []
        or transport["delete_session"] != "acknowledged"
        or transport["delete_runtime"] != "acknowledged"
        or transport["lease_minutes"] != 60
        or transport["chunk_bytes"] != 184320
        or (selected["accelerator"], selected["shape"]) not in SPECS
        or selected["variant"] != "VARIANT_GPU"
        or sha256_file(source) != transport["evidence_sha256"]
    ):
        raise ValueError("unverified ALPHA-37 CUDA lease, transfer or cleanup")
    evidence = directory / "verified"
    evidence.mkdir(mode=0o700)
    with zipfile.ZipFile(source) as archive:
        checkpoints = {f"checkpoints/{label}.pt" for label in LABELS}
        names = {"cuda.json", "formal-returns.npz", "canonical.json", *checkpoints}
        if set(archive.namelist()) != names or len(archive.namelist()) != len(names):
            raise ValueError("unexpected evidence members")
        archive.extractall(evidence)
    gpu = json.loads((evidence / "cuda.json").read_bytes())
    accelerator = selected["accelerator"]
    device_token = "RTX PRO 6000" if accelerator == "G4" else accelerator
    binding = gpu["binding"]
    input_meta = json.loads((directory / "input.json").read_bytes())
    canonical_path = evidence / "canonical.json"
    canonical = json.loads(canonical_path.read_bytes())
    if (
        gpu["sealed_looks"] != 0
        or device_token not in gpu["device_name"].upper()
        or gpu["vram_bytes"] < 10 * (1024**3)
        or not gpu["cuda"]
        or gpu["max_date"] != DEV_END
        or gpu["stocks"] != STOCKS
        or gpu["sessions"] != SESSIONS
        or gpu["folds"] != 20
        or gpu["prefix_probes"] != 23
        or gpu["trial_order"] != LABELS
        or gpu["bootstrap"]["draws"] != 20_000
        or not 1200 <= gpu["gpu_seconds"] <= 2700
        or input_meta != {key: binding[key] for key in input_meta}
        or binding["panel_sha256"] != sha256_file(directory / "panel.npz")
        or canonical["git_commit"] != binding["commit"]
        or canonical["preregistration"]["pack_sha256"] != binding["pack_sha256"]
        or not canonical["dev_gates"]["causality"]
        or sha256_file(canonical_path) != gpu["canonical_sha256"]
        or set(gpu["checkpoints"]) != set(LABELS)
    ):
        raise ValueError("canonical evidence or CUDA scope does not match the candidate")
    protocol = archived_repo_path(PROTOCOL).as_posix()
    archive_commit = archived_revision()
    for relative, expected in binding["source_sha256"].items():
        revision = archive_commit if relative == protocol else binding["commit"]
        if hashlib.sha256(_git("show", f"{revision}:{relative}")).hexdigest() != expected:
            raise ValueError(f"CUDA source mismatch at {relative}")
    for label, info in gpu["checkpoints"].items():
        if (
            sha256_file(evidence / "checkpoints" / f"{label}.pt") != info["sha256"]
            or not info["bitwise_target_parity"]
            or info["seeds"] != list(SEEDS)
        ):
            raise ValueError(f"{label}: checkpoint SHA-256, seed or target parity mismatch")
    return evidence, transport, gpu, canonical, load_panel(directory / "panel.npz")


def formal(directory: Path) -> dict:
    evidence, transport, gpu, canonical, panel = _verify(directory)
    with np.load(evidence / "formal-returns.npz", allow_pickle=False) as data:
        family, chosen, turnover = data["zero_fee"], data["primary"], data["daily_turnover"]
    if family.shape != (len(GRID), SESSIONS) or chosen.shape != (len(FEES), SESSIONS):
        raise ValueError("formal paths do not cover the full 12-trial CUDA evaluation")
    for bp, daily in zip(FEES, chosen, strict=True):
        keys = ("sharpe", "cagr", "maxDrawdown", "totalReturn")
        metrics = performance(daily, 252)
        values = canonical["cost_surface"][str(bp)]
        np.testing.assert_allclose(
            np.array([metrics[k] for k in keys], dtype=float),
            np.array([values[k] for k in keys], dtype=float),
            rtol=0,
            atol=5e-10,
            equal_nan=True,
        )
    overall = discovery(evidence, directory / "registry.json", panel, family, turnover, gpu["binding"])
    first = FIRST_REFIT + 1
    paired = {str(bp): shadow(evidence, panel, path, bp, first) for bp, path in zip(FEES, chosen, strict=True)}
    summary = {
        "schema": "bayn.alpha37.formal.v1",
        "canonical_sha256": gpu["canonical_sha256"],
        "evidence_sha256": transport["evidence_sha256"],
        "commit": gpu["binding"]["commit"],
        "sealed_looks": 0,
        "recursive": overall,
        "shadow": paired,
        "grantsLiveCapitalAuthority": False,
    }
    _json(evidence / "formal-summary.json", summary)
    return summary


_UPLOAD = """
import { S3Client } from "bun"
const [path, key, expected] = process.argv.slice(1)
const source = Bun.file(path)
const fail = (message) => { console.error(message); process.exit(1) }
const client = new S3Client({
  endpoint: Bun.env.AGENTS_ARTIFACTS_ENDPOINT, bucket: "agents-artifacts", region: "us-east-1",
})
const request = (method, options) => fetch(client.presign(key, { method, expiresIn: 90 }), {
  ...options, method, redirect: "error", decompress: false, signal: AbortSignal.timeout(40_000),
})
try {
  const put = await request("PUT", { headers: { "If-None-Match": "*" }, body: source })
  await put.body?.cancel()
  if (!put.ok && put.status !== 412) fail(`ALPHA-37 artifact PUT HTTP ${put.status}`)
  const stored = await request("GET")
  if (!stored.ok || !stored.body) fail(`ALPHA-37 artifact GET HTTP ${stored.status}`)
  const digest = new Bun.CryptoHasher("sha256")
  let size = 0
  for await (const chunk of stored.body) {
    size += chunk.byteLength
    if (size > source.size) fail("ALPHA-37 artifact readback exceeded expected size")
    digest.update(chunk)
  }
  if (size !== source.size || digest.digest("hex") !== expected) fail("ALPHA-37 artifact readback SHA-256 mismatch")
} catch {
  fail("ALPHA-37 artifact transport failed; verify existing artifact endpoint and identity")
}
"""


def upload(directory: Path) -> dict:
    evidence = directory / "verified"
    canonical = evidence / "canonical.json"
    summary = json.loads((evidence / "formal-summary.json").read_bytes())
    if summary["canonical_sha256"] != sha256_file(canonical):
        raise ValueError("formal result does not bind canonical evidence")
    uploaded = {"canonical.json": {"uri": upload_receipt(canonical, EXPERIMENT), "sha256": sha256_file(canonical)}}
    artifacts = {
        "input.json": directory / "input.json",
        "transport.json": directory / "transport.json",
        "evidence.zip": directory / "evidence.zip",
        "formal-summary.json": evidence / "formal-summary.json",
        "recursive-discovery.json": evidence / "recursive-discovery.json",
        "registry.json": directory / "registry.json",
        **{
            f"shadow-{bp}-{tag}.json": evidence / f"shadow-{bp}-{tag}.json"
            for bp in FEES
            for tag in ("with", "without")
        },
    }
    for name, path in artifacts.items():
        digest = sha256_file(path)
        key = f"bayn-research-experiments/alpha37/{digest}.{name}"
        result = subprocess.run(
            ["bun", "--no-install", "-e", _UPLOAD, "--", path, key, digest],
            capture_output=True,
            text=True,
            timeout=90,
            check=False,
        )
        if result.returncode:
            raise RuntimeError(result.stderr.strip() or f"artifact readback failed for {name}")
        uploaded[name] = {"uri": f"s3://agents-artifacts/{key}", "sha256": digest}
    _json(directory / "uploaded.json", uploaded)
    return uploaded


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("register", "formal", "upload"))
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    print(json.dumps({"register": register, "formal": formal, "upload": upload}[args.action](args.directory), indent=2))


if __name__ == "__main__":
    main()
