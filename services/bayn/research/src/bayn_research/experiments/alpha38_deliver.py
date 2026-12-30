"""Bind the ALPHA-38 dev paths to unchanged retrospective formal CLIs and private S3 evidence."""

from __future__ import annotations

import hashlib
import json
import math
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np

from bayn_research.data.alpha38 import DEV_END, ETFS, N_STOCKS, Panel, check_cpcv, load_panel
from bayn_research.experiments.alpha31_formal import _shadow_payload
from bayn_research.experiments.alpha38_gpu import EXPERIMENT, FEES, PRIMARY, TRIALS, WARMUP_SESSIONS, scoring_panel
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.run_alpha38 import CHECKED_FILES, write_json
from bayn_research.playground.dev_pack import ROOT, sha256_file
from bayn_research.playground.store import upload_receipt

REPO = ROOT.parents[2]
TOOLS = ROOT.parent / "tools"

_UPLOAD = """
import { S3Client } from "bun";
const [key, expected, type] = process.argv.slice(1);
try {
  const s3 = new S3Client({
    endpoint: Bun.env.AGENTS_ARTIFACTS_ENDPOINT, bucket: "agents-artifacts", region: "us-east-1"
  });
  const body = await Bun.stdin.arrayBuffer();
  const request = (method, options = {}) => fetch(s3.presign(key, { method, expiresIn: 60 }), {
    ...options, method, redirect: "error", decompress: false, signal: AbortSignal.timeout(25_000)
  });
  const put = await request("PUT", {body, headers: {"If-None-Match": "*", "Content-Type": type}});
  await put.body?.cancel();
  if (!put.ok && put.status !== 412) throw new Error("PUT HTTP " + put.status);
  const get = await request("GET");
  if (!get.ok) throw new Error("GET HTTP " + get.status);
  const observed = await get.arrayBuffer();
  if (observed.byteLength !== body.byteLength ||
      new Bun.CryptoHasher("sha256").update(observed).digest("hex") !== expected) {
    throw new Error("SHA-256 or byte count did not match");
  }
} catch (error) {
  const safe = /^(?:PUT|GET) HTTP [0-9]{3}$|^SHA-256 or byte count did not match$/u;
  console.error(safe.test(error.message) ? error.message : "S3 transport failed");
  process.exit(1);
}
"""


def _tool(name: str, *args: str | Path) -> dict:
    result = subprocess.run(
        ["bun", "--no-install", str(TOOLS / (name + ".ts")), *map(str, args)],
        cwd=REPO,
        text=True,
        capture_output=True,
        check=True,
        timeout=180,
    )
    return json.loads(result.stdout)


def _checked(work: Path) -> tuple[dict, Panel, np.ndarray, np.ndarray]:
    colab = work / "colab"
    lease = json.loads((colab / "lease.json").read_bytes())
    gpu = lease["gpu"]
    if (
        lease["runtimes_after_cleanup"] != []
        or lease["attempts"][-1]["delete_session"] != "confirmed"
        or lease["attempts"][-1]["delete_runtime"] != "confirmed"
        or gpu["max_date"] != DEV_END
        or gpu["sealed_looks"] != 0
        or gpu["crypto"] != 0
        or gpu["cpcv_splits"] != 20
        or gpu["bootstrap"]["draws"] != 20_000
        or gpu["checkpoint"]["parity"] is not True
        or sha256_file(work / "panel.npz") != gpu["panel_sha256"]
    ):
        raise ValueError("formal evaluation requires the verified ALPHA-38 dev-only GPU readback and cleanup")
    for name in CHECKED_FILES:
        path = colab / name
        expected = lease["readbacks"][name]
        if path.stat().st_size != expected["bytes"] or sha256_file(path) != expected["sha256"]:
            raise ValueError(f"Colab readback changed: {name}")
    check_cpcv(json.loads((colab / "canonical.json").read_bytes()))
    panel = scoring_panel(load_panel(work / "panel.npz"))
    if (
        gpu["warmup_sessions"] != WARMUP_SESSIONS
        or gpu["scored_sessions"] != len(panel.dates)
        or gpu["first_scored_date"] != str(panel.dates[0])
    ):
        raise ValueError("CUDA receipt does not match the registered scored calendar")
    with np.load(colab / "returns.npz", allow_pickle=False) as raw:
        if not np.array_equal(raw["dates"], panel.dates) or tuple(raw["trials"]) != tuple(TRIALS):
            raise ValueError("formal evaluation requires every registered trial and the exact dev calendar")
        daily, turnover = raw["returns"], raw["daily_turnover"]
    if daily.shape != (len(TRIALS), len(FEES), len(panel.dates)) or not np.isfinite(daily).all() or (daily <= -1).any():
        raise ValueError("invalid matched daily return family")
    return lease, panel, daily, turnover


def recursive(panel: Panel, daily: np.ndarray, turnover: np.ndarray, commit: str, out: Path) -> dict:
    timestamp = subprocess.check_output(["git", "show", "-s", "--format=%cI", commit], cwd=REPO, text=True).strip()
    registered_at = datetime.fromisoformat(timestamp).astimezone(UTC)

    def iso(at: datetime) -> str:
        return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")

    cohort = {
        "cohortId": "alpha-38-master-factorvae-dev-v1",
        "memberIds": list(TRIALS),
        "alphaNumerator": 1,
        "alphaDenominator": 40,
    }
    registration, registry = out / "registration.json", out / "registry.json"
    write_json(registration, {"cohort": cohort, "committedAt": iso(registered_at)})
    _tool("run-recursive-discovery", "--register-cohort", registration, registry)
    [record] = json.loads(registry.read_bytes())["records"]
    if sorted(record["cohort"]["memberIds"]) != sorted(TRIALS) or record["cohortId"] != cohort["cohortId"]:
        raise ValueError("recursive cohort differs from the preregistered family")

    stocks = panel.bars[:, :N_STOCKS]
    adv = float(np.nanmedian(stocks[..., 3] * stocks[..., 4], axis=0).min())
    if not math.isfinite(adv) or adv <= 0:
        raise ValueError("formal capacity requires observed development median USD liquidity for every stock")
    outcomes = {}
    for i, label in enumerate(TRIALS):
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": label,
            "cohortId": cohort["cohortId"],
            "cohortDigest": record["cohortDigest"],
            "generation": 1,
            # Use the existing XBRL family taxonomy; the generic metadata does not rebuild model weights.
            "family": "fundamental-xbrl",
            "parameters": {
                "lookbackSessions": 42,
                "bandMultiplierBps": 10_000,
                "rebalanceDeadbandBps": round(TRIALS[label].deadband * 10_000),
                "stopAtrMultipleBps": 15_000,
                "collarFloorBps": 50,
                "collarCapBps": 150,
                "volTargetBps": 1_500,
            },
            "universe": panel.symbols[:N_STOCKS],
            "oneWaySlippageBps": 5,
            "impactCoeffBps": 15,
            "targetAumUsd": 250_000,
            "referenceAdvUsd": adv,
            "cohortAlphaNumerator": cohort["alphaNumerator"],
            "cohortAlphaDenominator": cohort["alphaDenominator"],
            "bornAt": iso(registered_at + timedelta(seconds=1)),
            "evaluationMode": "retrospective-only",
        }
        path = out / f"{label}-request.json"
        write_json(
            path,
            {
                "manifest": manifest,
                "registeredCohort": record["cohort"],
                "cpcvDesign": {"testGroups": 3, "purgeBars": 20, "embargoBars": 5},
                **discovery_paths(daily[:, FEES.index(0)], turnover, i),
                "incumbentSleeveReturns": panel.baseline.T.tolist(),
                "incumbentPortfolioReturns": panel.baseline.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(TRIALS),
            },
        )
        result = _tool("run-recursive-discovery", path, "--registry", registry)
        if (
            result.get("candidateId") != label
            or result.get("cohortDigest") != record["cohortDigest"]
            or result.get("retrospectiveOnly") is not True
            or result.get("grantsLiveCapitalAuthority") is not False
            or result.get("prospectiveSelectorEValue") is not None
            or result.get("prospectivePromoted") is not False
        ):
            raise ValueError("recursive response is not matched retrospective evidence")
        outcomes[label] = result
    return {"registered_cohort": record, "evaluation": outcomes}


def shadow(panel: Panel, daily: np.ndarray, out: Path) -> dict:
    shy = panel.bars[:, N_STOCKS + ETFS.index("SHY"), 3]
    if not np.isfinite(shy).all():
        raise ValueError("missing SHY mark for allocator carry")
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    primary_idx = list(TRIALS).index(PRIMARY)
    candidate = daily[primary_idx, FEES.index(5)]
    actual = _shadow_payload(panel.dates, panel.baseline, carry, (EXPERIMENT, candidate), actual_ownership=True)
    actual["config"]["sleeves"][-1]["ownedSymbols"] = panel.symbols[:N_STOCKS]
    actual_file = out / "shadow-actual-rosters-request.json"
    write_json(actual_file, actual)
    try:
        _tool("run-meta-allocator-shadow", "--input", actual_file)
    except subprocess.CalledProcessError as err:
        if "already owned by" not in err.stderr:
            raise
    else:
        raise ValueError("expected overlapping real incumbent ownership to be rejected")

    def evaluate(name: str, returns: np.ndarray | None = None) -> dict:
        payload = _shadow_payload(
            panel.dates,
            panel.baseline,
            carry,
            None if returns is None else (EXPERIMENT, returns),
            actual_ownership=False,
        )
        if returns is not None:
            payload["config"]["sleeves"][-1]["ownedSymbols"] = panel.symbols[:N_STOCKS]
        source = out / f"shadow-{name}-request.json"
        write_json(source, payload)
        result = _tool("run-meta-allocator-shadow", "--input", source)
        if (
            result.get("schemaVersion") != "bayn.shadow-compounding-report.v1"
            or result.get("grantsLiveCapitalAuthority") is not False
            or [row["sessionDate"] for row in result["snapshots"]] != panel.dates.tolist()
        ):
            raise ValueError("unexpected shadow allocator receipt")
        write_json(out / f"shadow-{name}.json", result)
        return result

    control = evaluate("incumbents")
    base = int(control["snapshots"][-1]["closingWealthMicros"])
    if base <= 0:
        raise ValueError("non-positive incumbent shadow wealth")
    fees = {}
    for bp in (5, 10):
        report = evaluate(f"with-{bp}bp", daily[primary_idx, FEES.index(bp)])
        snapshots = report["snapshots"]
        wealth = int(snapshots[-1]["closingWealthMicros"])
        if wealth <= 0:
            raise ValueError("non-positive augmented shadow wealth")
        candidate_weight = [int(row["openingPlan"]["experimentWeightMicros"]) for row in snapshots]
        fees[str(bp)] = {
            "terminal_wealth_micros": str(wealth),
            "marginal_log_growth": math.log1p((wealth - base) / base),
            "marginal_wealth_micros": str(wealth - base),
            "sessions_with_experimental_weight": sum(x > 0 for x in candidate_weight),
            "max_experimental_weight_micros": max(candidate_weight),
        }
    return {
        "scope": "retrospective returns-only, isolated counterfactual inventories",
        "actual_rosters_rejected": True,
        "grants_live_capital_authority": False,
        "incumbents_terminal_wealth_micros": str(base),
        "fees": fees,
    }


def formal(work: Path) -> dict:
    lease, panel, daily, turnover = _checked(work)
    out = work / "formal"
    out.mkdir(mode=0o700)
    commit = lease["gpu"]["git_commit"]
    report = {
        "git_commit": commit,
        "max_date": DEV_END,
        "sealed_looks": 0,
        "first_scored_date": str(panel.dates[0]),
        "scored_sessions": len(panel.dates),
        "recursive": recursive(panel, daily, turnover, commit, out),
        "shadow": shadow(panel, daily, out),
    }
    write_json(out / "formal.json", report)
    return report


def upload_experiment_artifact(path: Path, suffix: str) -> dict:
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    key = f"bayn-research-experiments/alpha38/{digest}.{suffix}"
    content_type = "application/json" if suffix == "json" else "application/octet-stream"
    result = subprocess.run(
        ["bun", "--no-install", "-e", _UPLOAD, "--", key, digest, content_type],
        input=raw,
        capture_output=True,
        timeout=60,
        check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.decode().strip() or f"S3 readback failed for {path.name}")
    return {"uri": f"s3://agents-artifacts/{key}", "sha256": digest, "bytes": len(raw)}


def publish(work: Path) -> dict:
    lease, _, _ = _checked(work)
    colab, formal_dir = work / "colab", work / "formal"
    formal_report = json.loads((formal_dir / "formal.json").read_bytes())
    if formal_report["git_commit"] != lease["gpu"]["git_commit"] or formal_report["sealed_looks"] != 0:
        raise ValueError("formal and canonical evidence are not bound to the same dev-only CUDA run")
    datasets = [colab / name for name in ("lease.json", "gpu.json", "checkpoints.pt", "returns.npz")]
    datasets += [
        formal_dir / name
        for name in (
            "formal.json",
            "shadow-incumbents.json",
            "shadow-with-5bp.json",
            "shadow-with-10bp.json",
        )
    ]
    canonical = colab / "canonical.json"
    index = {
        "canonical.json": {
            "uri": upload_receipt(canonical, EXPERIMENT),
            "sha256": sha256_file(canonical),
            "bytes": canonical.stat().st_size,
        },
        **{path.name: upload_experiment_artifact(path, path.suffix[1:]) for path in datasets},
    }
    write_json(work / "artifacts.json", index)
    return index
