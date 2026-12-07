"""Attempt-aware GitHub Actions metrics and sanitized build records."""

import collections
import contextlib
import datetime as dt
import http.client
import http.server
import json
import math
import os
import pathlib
import re
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator

UTC = dt.timezone.utc
REPOSITORY = "proompteng/lab"
NIX_CACHE_FIELDS = {
    "attic_substitutions": "Attic substitutions",
    "nixos_substitutions": "cache.nixos.org substitutions",
    "local_builds": "Local derivation builds",
    "attic_upload_successes": "Attic upload successes",
    "attic_upload_failures": "Attic upload failures",
    "attic_download_failures": "Attic download failures",
    "nixos_download_failures": "cache.nixos.org download failures",
}
RUN_FIELDS = (
    "id",
    "run_attempt",
    "path",
    "status",
    "conclusion",
    "created_at",
    "run_started_at",
    "updated_at",
    "head_branch",
    "head_sha",
    "event",
    "html_url",
)
EVENTS = {"push", "pull_request", "workflow_dispatch", "schedule", "workflow_call"}
OUTCOMES = {
    "success",
    "failure",
    "cancelled",
    "skipped",
    "timed_out",
    "neutral",
    "action_required",
    "stale",
}
ACTIVE_STATES = ("in_progress", "queued", "waiting", "pending", "requested")
COLLECTION_PHASES = (
    "poll",
    "pending_live",
    "history",
    "pending_backfill",
    "prune",
    "loki",
    "refresh",
    "sleep",
)
MAX_LOG_BYTES = 16 * 1024 * 1024
LOKI_MAX_SAMPLE_AGE_SECONDS = 168 * 3600
COLLECTION_INTERVAL_SECONDS = 60
POLL_BUDGET_SECONDS = 30
POLL_RECENT_WINDOW_SECONDS = 3600
POLL_RECENT_OVERLAP_SECONDS = 600
TODAY_CATCHUP_BUDGET_SECONDS = 5
TODAY_RESCAN_INTERVAL_SECONDS = 300
GITHUB_CACHE_MAX_ENTRIES = 256
LOKI_FLUSH_BUDGET_SECONDS = 15
JOB_RETENTION_SECONDS = 90 * 86400
NONTERMINAL_JOB_GRACE_SECONDS = 10 * 60
CI_AUDIT_BUDGET_SECONDS = 5
CI_AUDIT_ROW_LIMIT = 100
COLLECTION_DELAY_METRIC = "ci_job_collection_delay_seconds"
METRICS = {
    "ci_observability_phase_active": (
        "gauge",
        "Whether the collector is currently executing this fixed phase.",
    ),
    "ci_observability_phase_elapsed_seconds": (
        "gauge",
        "Monotonic elapsed time of the current phase, or zero when inactive.",
    ),
    "ci_observability_phase_last_duration_seconds": (
        "gauge",
        "Duration of the last finished phase, regardless of outcome.",
    ),
    "ci_observability_phase_completions_total": (
        "counter",
        "Finished phases by outcome since process start.",
    ),
    COLLECTION_DELAY_METRIC: (
        "summary",
        "Cumulative delay from job completion to collection after initial installation.",
    ),
    "ci_job_duration_samples": (
        "gauge",
        "Job duration sample count by actual completion-time window.",
    ),
    "ci_job_phase_total_seconds": (
        "gauge",
        "Total phase duration in the completion-time window.",
    ),
    "ci_job_duration_percentile_seconds": (
        "gauge",
        "Job duration quantiles in the completion-time window.",
    ),
    "ci_jobs_completed": (
        "gauge",
        "Jobs completed in the selected rolling event-time window.",
    ),
    "ci_workflows_completed": (
        "gauge",
        "Workflow attempts completed in the rolling event-time window.",
    ),
    "ci_workflow_duration_percentile_seconds": (
        "gauge",
        "Workflow duration quantiles in the completion-time window.",
    ),
    "ci_buildkit_run_instructions": (
        "gauge",
        "Observed cached or uncached Dockerfile RUN vertices in the window.",
    ),
    "ci_nix_cache_events": (
        "gauge",
        "Nix substitutions and local build events reported by cache summaries.",
    ),
    "ci_jobs_active": ("gauge", "Jobs currently reported as nonterminal by GitHub."),
    "ci_workflows_active": (
        "gauge",
        "Workflow runs currently reported as nonterminal by GitHub.",
    ),
    "ci_job_oldest_queue_seconds": (
        "gauge",
        "Age of the oldest currently queued job in a cohort.",
    ),
    "ci_job_oldest_execution_seconds": (
        "gauge",
        "Age of the oldest currently running job in a cohort.",
    ),
    "ci_job_current_phase_age_seconds": (
        "gauge",
        "Oldest age of each current phase among nonterminal running jobs in a cohort.",
    ),
    "ci_observability_pending_attempts": (
        "gauge",
        "Discovered workflow attempts awaiting durable collection.",
    ),
    "ci_observability_unavailable_attempts": (
        "gauge",
        "Discovered attempts subsequently unavailable from GitHub.",
    ),
    "ci_observability_loki_pending_records": (
        "gauge",
        "Durable records awaiting Loki acknowledgement.",
    ),
    "ci_observability_oldest_loki_pending_seconds": (
        "gauge",
        "Age of the oldest record awaiting Loki acknowledgement.",
    ),
    "ci_observability_installed_timestamp_seconds": (
        "gauge",
        "Initial installation time retained across restarts.",
    ),
    "ci_observability_oldest_live_pending_seconds": (
        "gauge",
        "Age of the oldest pending attempt completed after installation.",
    ),
    "ci_observability_last_poll_timestamp_seconds": (
        "gauge",
        "Last successful current-run and active-job poll.",
    ),
    "ci_observability_last_history_scan_timestamp_seconds": (
        "gauge",
        "Last complete historical rerun discovery scan.",
    ),
    "ci_observability_last_history_progress_timestamp_seconds": (
        "gauge",
        "Last progress reading the historical run index, including initial discovery.",
    ),
    "ci_observability_collection_errors_total": (
        "counter",
        "Collection cycle failures since process start.",
    ),
    "ci_observability_github_rate_limit_remaining": (
        "gauge",
        "Remaining GitHub requests in the shared authentication quota.",
    ),
    "ci_observability_backfill_complete": (
        "gauge",
        "Historical discovery has completed and initial pending attempts are drained.",
    ),
    "ci_observability_cache_errors_total": (
        "counter",
        "Optional build-log downloads that failed without blocking job timing collection.",
    ),
    "ci_observability_loki_rejected_records": (
        "gauge",
        "Unacknowledged records retained after permanent Loki rejection.",
    ),
}


def timestamp(value):
    if not value or value.startswith("0001-"):
        return None
    return dt.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def seconds(start, end):
    a, b = timestamp(start), timestamp(end)
    return max(0.0, b - a) if a is not None and b is not None else None


def architecture(job):
    labels = " ".join((job.get("labels") or [])).lower()
    name = job["name"].lower()
    for text in (labels, name):
        if re.search(r"arm64|aarch64|ubuntu-[\w.]+-arm", text):
            return "arm64"
        if re.search(r"amd64|x86_64|\bx64\b", text):
            return "amd64"
    return "unknown"


def pool(job):
    if (job.get("runner_name") or "").startswith(("arc-amd64-", "arc-arm64-")) or any(
        re.fullmatch(r"arc-(amd64|arm64)(-tmpfs(-large)?)?", label)
        for label in (job.get("labels") or [])
    ):
        return "arc"
    if any(
        x.startswith(("ubuntu-", "macos-", "windows-"))
        for x in (job.get("labels") or [])
    ):
        return "github-hosted"
    return "other"


def phase(name):
    name = name.lower()
    if name.startswith("post ") or name == "complete job":
        return "cleanup"
    if name == "set up job":
        return "runner_setup"
    if "checkout" in name:
        return "checkout"
    if "artifact" in name and re.search(r"upload|download|retain", name):
        return "artifacts"
    if re.search(
        r"setup-buildkit|buildx|toolchain|set up nix|install |setup-crane|cosign-installer",
        name,
    ):
        return "toolchain"
    if re.search(r"warm .*attic|cache push|summarize .*cache", name):
        return "cache"
    if re.search(r"build.*(?:push|publish)", name):
        return "build_and_publish"
    if re.search(
        r"push|publish|image index|oci index|expose .*kargo|assemble .*index", name
    ):
        return "publish"
    if re.search(
        r"build.*(?:image|runtime|native|installer)|^build$|nix build|docker build",
        name,
    ):
        return "build"
    if re.search(r"test|verif|validat|proof|inspect|checksum|heartbeat", name):
        return "verify"
    return "other"


def cache_evidence(log):
    vertices, exports, build = {}, {}, 0
    for line in log.splitlines():
        match = re.search(r"#(\d+) (.*)", line)
        if not match:
            continue
        vertex, text = match.groups()
        if vertex == "0" and "building with" in text:
            build += 1
        key = (build, vertex)
        if re.search(r"\] RUN ", text):
            vertices[key] = False
        if text == "CACHED" and key in vertices:
            vertices[key] = True
        if text.startswith("exporting to GitHub Actions Cache"):
            exports[key] = ["cache_export", None]
        elif text.startswith(("exporting to image", "exporting to oci image format")):
            exports[key] = ["image_export", None]
        elif text.startswith("importing cache manifest"):
            exports[key] = ["cache_import", None]
        done = re.match(r"DONE (\d+(?:\.\d+)?)s", text)
        if done and key in exports:
            value = float(done[1])
            if math.isfinite(value):
                exports[key][1] = value
    if vertices:
        hits, total = sum(vertices.values()), len(vertices)
        state = "warm" if hits == total else "cold" if not hits else "mixed"
        durations = collections.defaultdict(float)
        for name, duration in exports.values():
            if duration is not None:
                durations[name] += duration
        return {
            "source": "buildkit_run_instructions",
            "state": state,
            "hits": hits,
            "total": total,
            "durations": dict(durations),
        }
    data = {}
    for key, title in NIX_CACHE_FIELDS.items():
        values = re.findall(r"\| " + re.escape(title) + r" \| (\d+) \|", log)
        if values:
            if len(values[-1]) <= 10:
                data[key] = int(values[-1])
    if all(
        key in data
        for key in ("attic_substitutions", "nixos_substitutions", "local_builds")
    ):
        return {
            "source": "nix_derivations",
            "state": "nix_builds" if data["local_builds"] else "nix_no_builds",
            **data,
            "durations": {},
        }
    return {"source": "unavailable", "state": "unknown", "durations": {}}


def job_record(run, job, families=()):
    created = job.get("created_at")
    started, completed = job.get("started_at"), job.get("completed_at")
    assigned = bool(job.get("runner_name"))
    durations = {}
    queue = seconds(created, started if assigned else completed)
    execution = seconds(started, completed) if assigned else None
    if queue is not None:
        durations["queue"] = queue
    if execution is not None:
        durations["execution"] = execution
    steps = []
    for step in job.get("steps") or []:
        duration = seconds(step.get("started_at"), step.get("completed_at"))
        if duration is None or step.get("conclusion") == "skipped":
            continue
        key = phase(step["name"])
        durations[key] = durations.get(key, 0) + duration
        steps.append(
            {
                "name": step["name"],
                "phase": key,
                "duration_seconds": duration,
                "outcome": step.get("conclusion"),
            }
        )
    if execution is not None:
        measured = sum(s["duration_seconds"] for s in steps)
        durations["unattributed"] = max(0.0, execution - measured)
    workflow = run["path"].split("@", 1)[0].rsplit("/", 1)[-1]
    outcome = job.get("conclusion") or "unknown"
    matched_families = {
        f["id"] for f in families if re.fullmatch(f["pattern"], job["name"])
    }
    return {
        "kind": "job",
        "repository": REPOSITORY,
        "workflow": workflow,
        "run_id": run["id"],
        "attempt": run["run_attempt"],
        "job_id": job["id"],
        "job_name": job["name"],
        "job_family": next(iter(matched_families))
        if len(matched_families) == 1
        else "unknown",
        "job_role": "build"
        if {"build", "build_and_publish"} & durations.keys()
        else "publish"
        if "publish" in durations
        else "validate"
        if "verify" in durations
        else "build"
        if re.search(r"\bbuild\b", job["name"], re.I)
        else "other",
        "architecture": architecture(job),
        "runner_pool": pool(job),
        "event": run["event"] if run["event"] in EVENTS else "other",
        "outcome": outcome if outcome in OUTCOMES else "unknown",
        "github_conclusion": outcome,
        "head_sha": run["head_sha"],
        "runner_name": (job.get("runner_name") or ""),
        "created_at": created,
        "started_at": started,
        "completed_at": completed,
        "started_at_ms": int((timestamp(started) or timestamp(created) or 0) * 1000),
        "completed_at_ms": int((timestamp(completed) or 0) * 1000),
        "run_url": f"https://github.com/proompteng/lab/actions/runs/{run['id']}/attempts/{run['run_attempt']}",
        "job_url": f"https://github.com/proompteng/lab/actions/runs/{run['id']}/job/{job['id']}",
        "durations": durations,
        "steps": steps,
    }


def labels(record, **extra):
    return {
        k: record[k]
        for k in (
            "workflow",
            "architecture",
            "runner_pool",
            "job_role",
            "job_family",
            "event",
            "outcome",
        )
    } | extra


def exposition(name, value, attributes=None):
    suffix = (
        "{"
        + ",".join(f"{k}={json.dumps(str(v))}" for k, v in sorted(attributes.items()))
        + "}"
        if attributes
        else ""
    )
    return f"{name}{suffix} {value}\n"


class Store:
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value REAL);
            CREATE TABLE IF NOT EXISTS attempts (
                run_id INTEGER, attempt INTEGER, updated TEXT, state TEXT,
                priority REAL, run TEXT, PRIMARY KEY(run_id, attempt)
            );
            CREATE TABLE IF NOT EXISTS jobs (
                job_id INTEGER PRIMARY KEY, run_id INTEGER, attempt INTEGER,
                completed REAL, record TEXT
            );
            CREATE INDEX IF NOT EXISTS jobs_completed ON jobs(completed);
            CREATE TABLE IF NOT EXISTS pending_jobs (
                job_id INTEGER PRIMARY KEY, priority REAL NOT NULL, record TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS observations (
                record_key TEXT, phase TEXT, PRIMARY KEY(record_key, phase)
            );
            CREATE TABLE IF NOT EXISTS aggregates (
                metric TEXT, labels TEXT, count INTEGER, total REAL, buckets TEXT,
                PRIMARY KEY(metric, labels)
            );
            CREATE TABLE IF NOT EXISTS outbox (
                id INTEGER PRIMARY KEY AUTOINCREMENT, stamp TEXT, labels TEXT, line TEXT
            );
            CREATE TABLE IF NOT EXISTS loki_rejections (
                id INTEGER PRIMARY KEY, stamp TEXT, labels TEXT, line TEXT,
                reason TEXT, rejected_at REAL
            );
        """)
        # Build the index before starting the projection worker, which has a five-second budget.
        self.db.execute(
            "CREATE INDEX IF NOT EXISTS ci_audit_attempt_jobs ON jobs(run_id, attempt, job_id)"
        )
        with self.db:
            self.db.execute(
                "INSERT OR IGNORE INTO metadata VALUES ('installed_at', ?)",
                (time.time(),),
            )
        self.installed_at = self.db.execute(
            "SELECT value FROM metadata WHERE key='installed_at'"
        ).fetchone()[0]

    def discover(self, run, now, backfill_days=14):
        run = {k: run.get(k) for k in RUN_FIELDS}
        if run["status"] != "completed":
            return
        updated = timestamp(run["updated_at"])
        if updated is None or updated < now - backfill_days * 86400:
            return
        encoded = json.dumps(run)
        with self.db:
            for attempt in range(1, run["run_attempt"] + 1):
                self.db.execute(
                    "INSERT OR IGNORE INTO attempts VALUES (?, ?, ?, 'pending', ?, ?)",
                    (run["id"], attempt, run["updated_at"], updated, encoded),
                )

    def pending(
        self,
        *,
        include_backfill: bool = True,
        after: tuple[float, int, int] | None = None,
    ):
        return self.db.execute(
            """SELECT * FROM attempts
            WHERE state='pending' AND (priority >= ? OR ?)
            ORDER BY priority < ?, (priority, run_id, attempt) <= (?, ?, ?),
                     priority, run_id, attempt LIMIT 1""",
            (
                self.installed_at,
                include_backfill,
                self.installed_at,
                *(after or (None,) * 3),
            ),
        ).fetchone()

    def defer_job(self, record, now):
        with self.db:
            self.db.execute(
                """INSERT OR IGNORE INTO pending_jobs
                SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE job_id=?)""",
                (
                    record["job_id"],
                    timestamp(record["completed_at"]) or now,
                    json.dumps(record),
                    record["job_id"],
                ),
            )

    def pending_job(self):
        return self.db.execute(
            "SELECT priority, record FROM pending_jobs ORDER BY priority, job_id LIMIT 1"
        ).fetchone()

    def observe_collection_delay(self, record):
        inserted = self.db.execute(
            "INSERT OR IGNORE INTO observations VALUES (?, 'collection_delay')",
            (str(record["job_id"]),),
        ).rowcount
        if not inserted:
            return
        # Preserve the retained schema and leave existing bucket data untouched.
        self.db.execute(
            """INSERT INTO aggregates (metric, labels, count, total, buckets)
               VALUES (?, ?, 1, ?, '[]')
               ON CONFLICT (metric, labels) DO UPDATE SET
                   count = aggregates.count + 1, total = aggregates.total + excluded.total""",
            (
                COLLECTION_DELAY_METRIC,
                json.dumps(labels(record), sort_keys=True),
                record["collection_delay_seconds"],
            ),
        )

    def save_job(self, record, cache):
        observed = time.time()
        completed = timestamp(record["completed_at"])
        live = completed is not None and completed >= self.installed_at
        record = record | {
            "observed_at": dt.datetime.fromtimestamp(observed, UTC).isoformat(),
            "collection_mode": "live" if live else "backfill",
            "collection_delay_seconds": max(0, observed - completed)
            if completed is not None
            else None,
            "cache": cache,
            "cache_state": cache["state"],
            "cache_hits": cache.get("hits"),
            "cache_total": cache.get("total"),
            **{
                key + "_seconds": record["durations"].get(key)
                for key in ("queue", "execution", "build", "publish")
            },
        }
        resource_query = {
            "var-workflow": record["workflow"],
            "var-architecture": record["architecture"],
            "var-runner_pool": record["runner_pool"],
            "var-job_role": record["job_role"],
            "var-job_family": record["job_family"],
            "var-event": record["event"],
            "var-runner_pod": record["runner_name"],
            "from": max(0, record["started_at_ms"] - 120000),
            "to": record["completed_at_ms"] + 60000,
        }
        record["resource_url"] = "/d/ci-build-performance?" + urllib.parse.urlencode(
            resource_query
        )
        encoded = json.dumps(record, sort_keys=True, separators=(",", ":"))
        with self.db:
            self.db.execute(
                "DELETE FROM pending_jobs WHERE job_id=?", (record["job_id"],)
            )
            inserted = self.db.execute(
                "INSERT OR IGNORE INTO jobs VALUES (?, ?, ?, ?, ?)",
                (
                    record["job_id"],
                    record["run_id"],
                    record["attempt"],
                    timestamp(record["completed_at"]),
                    encoded,
                ),
            ).rowcount
            if not inserted:
                return False
            if live:
                self.observe_collection_delay(record)
            stream = {"service": "ci-observability", "kind": "job", **labels(record)}
            self.db.execute(
                "INSERT INTO outbox(stamp, labels, line) VALUES (?, ?, ?)",
                (str(time.time_ns()), json.dumps(stream, sort_keys=True), encoded),
            )
        return True

    def finish(self, run, jobs):
        starts = [
            timestamp(j.get("created_at"))
            for j in jobs
            if timestamp(j.get("created_at")) is not None
        ]
        ends = [
            timestamp(j.get("completed_at"))
            for j in jobs
            if timestamp(j.get("completed_at")) is not None
        ]
        start = min(starts) if starts else timestamp(run["run_started_at"])
        end = max(ends) if ends else timestamp(run["updated_at"])
        record = {k: run.get(k) for k in RUN_FIELDS} | {
            "kind": "workflow",
            "workflow": run["path"].split("@", 1)[0].rsplit("/", 1)[-1],
            "duration_seconds": max(0, end - start)
            if start is not None and end is not None
            else None,
            "job_count": len(jobs),
            "completed_at": dt.datetime.fromtimestamp(end, UTC).isoformat()
            if end is not None
            else None,
            "run_url": f"https://github.com/proompteng/lab/actions/runs/{run['id']}/attempts/{run['run_attempt']}",
        }
        # Retain the branch for SQL without expanding the existing Loki records.
        head_branch = record.pop("head_branch")
        attrs = {
            "workflow": record["workflow"],
            "event": run["event"] if run["event"] in EVENTS else "other",
            "outcome": run["conclusion"]
            if run["conclusion"] in OUTCOMES
            else "unknown",
        }
        with self.db:
            row = self.db.execute(
                "SELECT state FROM attempts WHERE run_id=? AND attempt=?",
                (run["id"], run["run_attempt"]),
            ).fetchone()
            if row and row["state"] == "complete":
                return
            self.db.execute(
                "UPDATE attempts SET state='complete', run=? WHERE run_id=? AND attempt=?",
                (
                    json.dumps(record | {"head_branch": head_branch}),
                    run["id"],
                    run["run_attempt"],
                ),
            )
            self.db.execute(
                "INSERT INTO outbox(stamp, labels, line) VALUES (?, ?, ?)",
                (
                    str(time.time_ns()),
                    json.dumps(
                        {"service": "ci-observability", "kind": "workflow", **attrs},
                        sort_keys=True,
                    ),
                    json.dumps(record, sort_keys=True, separators=(",", ":")),
                ),
            )

    def render(self, now):
        output = [
            f"# HELP {name} {help_text}\n# TYPE {name} {kind}\n"
            for name, (kind, help_text) in METRICS.items()
        ]
        for row in self.db.execute(
            "SELECT labels, count, total FROM aggregates WHERE metric=? ORDER BY labels",
            (COLLECTION_DELAY_METRIC,),
        ):
            attrs = json.loads(row["labels"])
            output.append(
                exposition(COLLECTION_DELAY_METRIC + "_count", row["count"], attrs)
            )
            output.append(
                exposition(COLLECTION_DELAY_METRIC + "_sum", row["total"], attrs)
            )
        grouped = collections.defaultdict(list)
        counts = collections.Counter()
        cache_counts = collections.Counter()
        for row in self.db.execute(
            "SELECT record FROM jobs WHERE completed >= ?", (now - (7 * 86400 + 3600),)
        ):
            record = json.loads(row["record"])
            age = now - timestamp(record["completed_at"])
            base = labels(record)
            for window, included in (
                ("1h", 0 <= age <= 3600),
                ("7d_baseline", 3600 < age <= (7 * 86400 + 3600)),
            ):
                if not included:
                    continue
                counts[(json.dumps(base, sort_keys=True), window)] += 1
                cache = record["cache"]
                if cache["source"] == "buildkit_run_instructions":
                    for result, value in (
                        ("hit", cache["hits"]),
                        ("miss", cache["total"] - cache["hits"]),
                    ):
                        cache_counts[
                            (
                                "ci_buildkit_run_instructions",
                                json.dumps(
                                    base | {"window": window, "result": result},
                                    sort_keys=True,
                                ),
                            )
                        ] += value
                elif cache["source"] == "nix_derivations":
                    for key in NIX_CACHE_FIELDS:
                        if key not in cache:
                            continue
                        cache_counts[
                            (
                                "ci_nix_cache_events",
                                json.dumps(
                                    base | {"window": window, "kind": key},
                                    sort_keys=True,
                                ),
                            )
                        ] += cache[key]
                durations = record["durations"] | {
                    "buildkit_" + k: v for k, v in record["cache"]["durations"].items()
                }
                for key, value in durations.items():
                    attrs = base | {
                        "phase": key,
                        "cache_state": record["cache"]["state"],
                        "window": window,
                    }
                    grouped[json.dumps(attrs, sort_keys=True)].append(value)
        for encoded, values in grouped.items():
            attrs = json.loads(encoded)
            # Grafana's cache_state variable reads labels from all sample cohorts.
            output.append(exposition("ci_job_duration_samples", len(values), attrs))
            phase_name = attrs["phase"]
            recent = attrs["window"] == "1h"
            success = attrs["outcome"] == "success"
            whole_job = phase_name in {"execution", "queue"}
            buildkit_timing = phase_name in {
                "buildkit_cache_import",
                "buildkit_cache_export",
                "buildkit_image_export",
            }
            if recent and not whole_job and not phase_name.startswith("buildkit_"):
                output.append(
                    exposition("ci_job_phase_total_seconds", sum(values), attrs)
                )
            if recent and (buildkit_timing or (success and whole_job)):
                quantiles = (0.5, 0.95)
            elif success and phase_name == "execution":
                # The comparison panel and duration alert use only the baseline median.
                quantiles = (0.5,)
            else:
                continue
            values.sort()
            for quantile in quantiles:
                index = (len(values) - 1) * quantile
                lower, upper = math.floor(index), math.ceil(index)
                value = values[lower] + (values[upper] - values[lower]) * (
                    index - lower
                )
                output.append(
                    exposition(
                        "ci_job_duration_percentile_seconds",
                        value,
                        attrs | {"percentile": int(quantile * 100)},
                    )
                )
        for (encoded, window), value in counts.items():
            output.append(
                exposition(
                    "ci_jobs_completed", value, json.loads(encoded) | {"window": window}
                )
            )
        for (metric, encoded), value in cache_counts.items():
            output.append(exposition(metric, value, json.loads(encoded)))
        workflow_groups = collections.defaultdict(list)
        for row in self.db.execute(
            "SELECT run FROM attempts WHERE state='complete' AND priority>=?",
            (now - (7 * 86400 + 3600),),
        ):
            record = json.loads(row["run"])
            completed = timestamp(record.get("completed_at"))
            if completed is None:
                continue
            age = now - completed
            attrs = {
                "workflow": record["workflow"],
                "event": record["event"] if record["event"] in EVENTS else "other",
                "outcome": record["conclusion"]
                if record["conclusion"] in OUTCOMES
                else "unknown",
            }
            for window, included in (
                ("1h", 0 <= age <= 3600),
                ("7d_baseline", 3600 < age <= (7 * 86400 + 3600)),
            ):
                if included:
                    workflow_groups[
                        json.dumps(attrs | {"window": window}, sort_keys=True)
                    ].append(record["duration_seconds"])
        for encoded, values in workflow_groups.items():
            attrs = json.loads(encoded)
            output.append(exposition("ci_workflows_completed", len(values), attrs))
            values = sorted(v for v in values if v is not None)
            if values:
                for quantile in (0.5, 0.95):
                    index = (len(values) - 1) * quantile
                    lower, upper = math.floor(index), math.ceil(index)
                    value = values[lower] + (values[upper] - values[lower]) * (
                        index - lower
                    )
                    output.append(
                        exposition(
                            "ci_workflow_duration_percentile_seconds",
                            value,
                            attrs | {"percentile": int(quantile * 100)},
                        )
                    )
        output.append(
            exposition(
                "ci_observability_pending_attempts",
                self.db.execute(
                    "SELECT COUNT(*) FROM attempts WHERE state='pending'"
                ).fetchone()[0],
            )
        )
        output.append(
            exposition(
                "ci_observability_unavailable_attempts",
                self.db.execute(
                    "SELECT COUNT(*) FROM attempts WHERE state='unavailable'"
                ).fetchone()[0],
            )
        )
        output.append(
            exposition(
                "ci_observability_loki_pending_records",
                self.db.execute("SELECT COUNT(*) FROM outbox").fetchone()[0],
            )
        )
        output.append(
            exposition(
                "ci_observability_loki_rejected_records",
                self.db.execute("SELECT COUNT(*) FROM loki_rejections").fetchone()[0],
            )
        )
        oldest = self.db.execute(
            "SELECT MIN(CAST(stamp AS INTEGER)) FROM outbox"
        ).fetchone()[0]
        output.append(
            exposition(
                "ci_observability_oldest_loki_pending_seconds",
                max(0, now - oldest / 1e9) if oldest else 0,
            )
        )
        output.append(
            exposition(
                "ci_observability_installed_timestamp_seconds", self.installed_at
            )
        )
        pending = self.db.execute(
            "SELECT MIN(priority) FROM attempts WHERE state='pending' AND priority>=?",
            (self.installed_at,),
        ).fetchone()[0]
        output.append(
            exposition(
                "ci_observability_oldest_live_pending_seconds",
                max(0, now - pending) if pending else 0,
            )
        )
        return "".join(output)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class GitHubError(RuntimeError):
    def __init__(self, status):
        self.status = status
        super().__init__(f"GitHub API returned HTTP {status}")


class GitHubQuotaError(RuntimeError):
    pass


class CollectionBudgetExceeded(RuntimeError):
    pass


def ci_audit_timestamp(value):
    stamp = timestamp(value)
    return dt.datetime.fromtimestamp(stamp, UTC) if stamp is not None else None


def ci_audit_failure_category(job):
    conclusion = job["github_conclusion"]
    if conclusion in {"timed_out", "startup_failure"}:
        return conclusion
    if conclusion == "failure":
        return next(
            (step["phase"] for step in job["steps"] if step["outcome"] == "failure"),
            "unattributed",
        )
    return None


def ci_audit_batch(db, cutoff):
    # Keep checkpoints separate so reverting the collector does not change the
    # SQLite tables older collectors write. A terminal attempt's job set can be paged by ID.
    db.executescript("""
        CREATE TABLE IF NOT EXISTS ci_audit_checkpoints (
            run_id INTEGER NOT NULL, attempt INTEGER NOT NULL, job_cursor INTEGER NOT NULL,
            priority REAL NOT NULL, PRIMARY KEY (run_id, attempt)
        );
        CREATE INDEX IF NOT EXISTS ci_audit_checkpoints_expiry ON ci_audit_checkpoints(priority);
        CREATE INDEX IF NOT EXISTS ci_audit_completed_attempts ON attempts(priority DESC, run_id, attempt)
          WHERE state='complete';
    """)
    workflows, jobs, checkpoints = {}, [], []
    pending = db.execute(
        """SELECT a.run_id, a.attempt, COALESCE(c.job_cursor, 0), a.priority
           FROM attempts AS a LEFT JOIN ci_audit_checkpoints AS c USING (run_id, attempt)
           WHERE a.state='complete' AND a.priority >= ? AND COALESCE(c.job_cursor, 0) >= 0
           ORDER BY a.priority DESC, a.run_id, a.attempt LIMIT ?""",
        (cutoff.timestamp(), CI_AUDIT_ROW_LIMIT),
    )
    for run_id, attempt, cursor, priority in pending:
        room = CI_AUDIT_ROW_LIMIT - len(workflows) - len(jobs)
        if run_id not in workflows:
            if room < 2:
                break
            # A late backfill of an old attempt must not replace the latest outcome.
            run = json.loads(
                db.execute(
                    """SELECT run FROM attempts WHERE run_id=? AND state='complete'
                       ORDER BY attempt DESC LIMIT 1""",
                    (run_id,),
                ).fetchone()[0]
            )
            workflows[run_id] = (
                run_id,
                run["workflow"][:255],
                (run.get("head_branch") or "")[:255] or None,
                run["head_sha"],
                run["event"],
                run["status"],
                run["conclusion"],
                ci_audit_timestamp(run["created_at"]),
                ci_audit_timestamp(run["updated_at"]),
                run["duration_seconds"],
                REPOSITORY,
            )
            room -= 1
        if not room:
            break
        batch = db.execute(
            """SELECT job_id, record FROM jobs
               WHERE run_id=? AND attempt=? AND job_id>? ORDER BY job_id LIMIT ?""",
            (run_id, attempt, cursor, room + 1),
        ).fetchall()
        for job_id, record in batch[:room]:
            job = json.loads(record)
            jobs.append(
                (
                    job_id,
                    run_id,
                    job["workflow"][:255],
                    job["job_name"][:512],
                    job["runner_name"][:255] or None,
                    "completed",
                    job["github_conclusion"],
                    ci_audit_timestamp(job["started_at"]),
                    ci_audit_timestamp(job["completed_at"]),
                    job["durations"].get("execution"),
                    ci_audit_failure_category(job),
                )
            )
        checkpoints.append(
            (run_id, attempt, batch[room - 1][0] if len(batch) > room else -1, priority)
        )
    return workflows.values(), jobs, checkpoints


def project_ci_audit(path, database_url):
    if not database_url:
        return
    try:
        import psycopg

        cutoff = dt.datetime.fromtimestamp(time.time() - JOB_RETENTION_SECONDS, UTC)
        with contextlib.closing(sqlite3.connect(path)) as cache:
            cache.row_factory = sqlite3.Row
            workflows, jobs, checkpoints = ci_audit_batch(cache, cutoff)
            with (
                psycopg.connect(
                    database_url,
                    user="ci_audit_writer",
                    connect_timeout=2,
                    options="-c lock_timeout=1000 -c statement_timeout=2000 -c transaction_timeout=4000",
                ) as db,
                db.cursor() as cursor,
            ):
                if workflows:
                    cursor.executemany(
                        """INSERT INTO ci_audit.workflow_runs
                           (run_id, workflow_name, head_branch, head_sha, event, status, conclusion,
                            created_at, updated_at, duration_seconds, repository)
                           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                           ON CONFLICT (run_id) DO UPDATE SET
                             workflow_name=EXCLUDED.workflow_name, head_branch=EXCLUDED.head_branch,
                             head_sha=EXCLUDED.head_sha, event=EXCLUDED.event, status=EXCLUDED.status,
                             conclusion=EXCLUDED.conclusion, created_at=EXCLUDED.created_at,
                             updated_at=EXCLUDED.updated_at, duration_seconds=EXCLUDED.duration_seconds,
                             repository=EXCLUDED.repository, synced_at=EXCLUDED.synced_at
                           WHERE workflow_runs.updated_at <= EXCLUDED.updated_at""",
                        workflows,
                    )
                if jobs:
                    cursor.executemany(
                        """INSERT INTO ci_audit.job_runs
                           (job_id, run_id, workflow_name, job_name, runner_name, status, conclusion,
                            started_at, completed_at, duration_seconds, failure_category)
                           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                           ON CONFLICT (job_id) DO NOTHING""",
                        jobs,
                    )
                cursor.execute(
                    """WITH refreshed AS (
                         INSERT INTO ci_audit.failure_clusters
                           (cluster_key, workflow_name, job_name, failure_category,
                            sample_run_id, occurrences_24h, last_seen_at)
                         SELECT encode(sha256(convert_to(
                                  jsonb_build_array(workflow_name, job_name, failure_category)::text,
                                  'UTF8')), 'hex'),
                                workflow_name, job_name, failure_category,
                                (array_agg(run_id ORDER BY completed_at DESC, job_id DESC))[1],
                                count(*), max(completed_at)
                         FROM ci_audit.job_runs
                         WHERE failure_category IS NOT NULL
                           AND completed_at BETWEEN now() - interval '24 hours' AND now()
                         GROUP BY workflow_name, job_name, failure_category
                         ORDER BY count(*) DESC, max(completed_at) DESC, 1
                         LIMIT %s
                         ON CONFLICT (cluster_key) DO UPDATE SET
                           sample_run_id=EXCLUDED.sample_run_id, occurrences_24h=EXCLUDED.occurrences_24h,
                           last_seen_at=EXCLUDED.last_seen_at, synced_at=EXCLUDED.synced_at
                         RETURNING cluster_key
                       )
                       DELETE FROM ci_audit.failure_clusters WHERE cluster_key IN (
                         SELECT cluster_key FROM ci_audit.failure_clusters AS previous
                         WHERE NOT EXISTS (SELECT 1 FROM refreshed WHERE cluster_key=previous.cluster_key)
                         ORDER BY cluster_key LIMIT %s
                       )""",
                    (CI_AUDIT_ROW_LIMIT, CI_AUDIT_ROW_LIMIT),
                )
                cursor.execute(
                    """DELETE FROM ci_audit.job_runs WHERE job_id IN (
                           SELECT job_id FROM ci_audit.workflow_runs JOIN ci_audit.job_runs USING (run_id)
                           WHERE updated_at < %s ORDER BY updated_at, run_id, job_id LIMIT %s
                       )""",
                    (cutoff, CI_AUDIT_ROW_LIMIT),
                )
                cursor.execute(
                    """DELETE FROM ci_audit.workflow_runs WHERE run_id IN (
                           SELECT run_id FROM ci_audit.workflow_runs AS run WHERE updated_at < %s
                           AND NOT EXISTS (SELECT 1 FROM ci_audit.job_runs WHERE run_id=run.run_id)
                           ORDER BY updated_at, run_id LIMIT %s
                       )""",
                    (cutoff, CI_AUDIT_ROW_LIMIT),
                )
            # Commit Postgres first. An interruption before this mark replays safe upserts.
            with cache:
                cache.executemany(
                    """INSERT INTO ci_audit_checkpoints VALUES (?, ?, ?, ?)
                       ON CONFLICT (run_id, attempt) DO UPDATE SET job_cursor=excluded.job_cursor""",
                    checkpoints,
                )
                cache.execute(
                    """DELETE FROM ci_audit_checkpoints WHERE (run_id, attempt) IN (
                           SELECT run_id, attempt FROM ci_audit_checkpoints
                           WHERE priority < ? ORDER BY priority LIMIT ?
                       )""",
                    (cutoff.timestamp(), CI_AUDIT_ROW_LIMIT),
                )
    except Exception as error:
        ci_audit_error(error)


def ci_audit_error(error):
    # Driver exceptions can include connection details; never print their text.
    print(
        json.dumps(
            {"event": "ci_audit_projection_failed", "error_type": type(error).__name__}
        ),
        flush=True,
    )


def run_ci_audit(deadline):
    timeout = min(CI_AUDIT_BUDGET_SECONDS, deadline - time.monotonic())
    if timeout < 1:
        return
    # Isolate DNS, libpq and rollback so even a stuck native call can be killed.
    try:
        subprocess.run(
            [sys.executable, __file__, "--project-ci-audit"],
            timeout=timeout,
            stderr=subprocess.DEVNULL,
            check=True,
        )
    except (OSError, subprocess.SubprocessError) as error:
        ci_audit_error(error)


@contextlib.contextmanager
def before_deadline(deadline: float, operation: str) -> Iterator[None]:
    # The collector runs on the main thread. Socket timeouts alone do not bound streaming responses.
    def expire(*_args):
        raise CollectionBudgetExceeded(f"{operation} exceeded its wall-clock budget")

    remaining = deadline - time.monotonic()
    if remaining <= 0:
        expire()
    previous = signal.signal(signal.SIGALRM, expire)
    try:
        signal.setitimer(signal.ITIMER_REAL, remaining)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


class GitHub:
    def __init__(self, token):
        self.token = token
        self.cache: collections.OrderedDict[str, tuple[str, dict]] = (
            collections.OrderedDict()
        )
        self.blocked_until, self.remaining = 0, 5000
        self.reset_at = 0
        self.opener = urllib.request.build_opener(NoRedirect)

    def get(self, path, conditional=False):
        self.check_quota()
        headers = {
            "Authorization": "Bearer " + self.token,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "lab-ci-observability",
        }
        if conditional and path in self.cache:
            headers["If-None-Match"] = self.cache[path][0]
        request = urllib.request.Request(
            "https://api.github.com/repos/proompteng/lab/" + path, headers=headers
        )
        try:
            response = self.opener.open(request, timeout=15)
        except urllib.error.HTTPError as error:
            self.backoff(error)
            if error.code == 304 and path in self.cache:
                error.close()
                self.cache.move_to_end(path)
                return self.cache[path][1]
            code = error.code
            error.close()
            raise GitHubError(code) from None
        with response:
            self.read_quota(response.headers)
            data = json.load(response)
            if "workflow_runs" in data:
                data["workflow_runs"] = [
                    {k: r.get(k) for k in RUN_FIELDS} for r in data["workflow_runs"]
                ]
            if conditional and response.headers.get("ETag"):
                self.cache[path] = (response.headers["ETag"], data)
                self.cache.move_to_end(path)
                while len(self.cache) > GITHUB_CACHE_MAX_ENTRIES:
                    self.cache.popitem(last=False)
            return data

    def check_quota(self):
        if time.time() < self.blocked_until:
            raise GitHubQuotaError("GitHub rate-limit backoff is active")
        if self.remaining < 1000 and time.time() < self.reset_at:
            raise GitHubQuotaError(
                "GitHub shared API quota reserve reached; waiting for reset"
            )

    def read_quota(self, headers):
        self.remaining = int(headers.get("X-RateLimit-Remaining", self.remaining))
        self.reset_at = int(headers.get("X-RateLimit-Reset", self.reset_at))

    def backoff(self, error):
        self.read_quota(error.headers)
        if error.code in (403, 429):
            wait = int(error.headers.get("Retry-After", "60"))
            if self.remaining == 0:
                wait = max(wait, self.reset_at - int(time.time()))
            self.blocked_until = time.time() + wait

    def pages(self, path, key, conditional=False):
        separator = "&" if "?" in path else "?"
        page = 1
        while True:
            data = self.get(f"{path}{separator}per_page=100&page={page}", conditional)
            yield from data[key]
            if page * 100 >= data["total_count"]:
                break
            page += 1

    def runs(self, start, end, conditional=True):
        query = urllib.parse.urlencode({"created": f"{start}..{end}"})
        data = self.get("actions/runs?" + query + "&per_page=100&page=1", conditional)
        if data["total_count"] > 1000:
            a, b = timestamp(start), timestamp(end)
            if b - a <= 1:
                raise RuntimeError(
                    "GitHub run search exceeds 1000 results in one second"
                )
            mid = (
                dt.datetime.fromtimestamp(int((a + b) / 2), UTC)
                .isoformat()
                .replace("+00:00", "Z")
            )
            yield from self.runs(start, mid, conditional)
            yield from self.runs(mid, end, conditional)
            return
        yield from data["workflow_runs"]
        for page in range(2, math.ceil(data["total_count"] / 100) + 1):
            yield from self.get(
                "actions/runs?" + query + f"&per_page=100&page={page}", conditional
            )["workflow_runs"]

    def log(self, job_id):
        self.check_quota()
        request = urllib.request.Request(
            f"https://api.github.com/repos/proompteng/lab/actions/jobs/{job_id}/logs",
            headers={
                "Authorization": "Bearer " + self.token,
                "User-Agent": "lab-ci-observability",
            },
        )
        try:
            response = self.opener.open(request, timeout=15)
        except urllib.error.HTTPError as error:
            self.backoff(error)
            if error.code != 302:
                error.close()
                return None
            location = error.headers.get("Location", "")
            error.close()
            if not location.startswith("https://"):
                return None
            # Signed log URLs receive no GitHub Authorization header.
            response = urllib.request.urlopen(location, timeout=20)
        with response:
            data = response.read(MAX_LOG_BYTES + 1)
        return (
            data.decode("utf-8", errors="replace")
            if len(data) <= MAX_LOG_BYTES
            else None
        )


class CollectionPhases:
    """Small in-memory snapshots readable while the collector is blocked on I/O."""

    def __init__(self):
        self.lock = threading.Lock()
        self.active = None
        self.started = 0
        self.durations = dict.fromkeys(COLLECTION_PHASES, 0)
        self.completions = collections.Counter()

    @contextlib.contextmanager
    def track(self, phase):
        if phase not in COLLECTION_PHASES:
            raise ValueError("Unknown collection phase")
        started = time.monotonic()
        with self.lock:
            if self.active is not None:
                raise RuntimeError("Collection phases must not overlap")
            self.active, self.started = phase, started
        outcome = "interrupted"
        try:
            yield
            outcome = "success"
        except Exception:
            outcome = "error"
            raise
        finally:
            duration = max(0, time.monotonic() - started)
            with self.lock:
                self.durations[phase] = duration
                self.completions[phase, outcome] += 1
                self.active = None

    def render(self):
        with self.lock:
            active = self.active
            elapsed = max(0, time.monotonic() - self.started) if active else 0
            durations = self.durations.copy()
            completions = self.completions.copy()
        metrics = ""
        for phase in COLLECTION_PHASES:
            attrs = {"phase": phase}
            metrics += exposition(
                "ci_observability_phase_active", int(active == phase), attrs
            )
            metrics += exposition(
                "ci_observability_phase_elapsed_seconds",
                elapsed if active == phase else 0,
                attrs,
            )
            metrics += exposition(
                "ci_observability_phase_last_duration_seconds", durations[phase], attrs
            )
            for outcome in ("success", "error", "interrupted"):
                metrics += exposition(
                    "ci_observability_phase_completions_total",
                    completions[phase, outcome],
                    attrs | {"outcome": outcome},
                )
        return metrics


class Collector:
    def __init__(self, store, api, workflows, loki_url):
        self.store, self.api, self.workflows, self.loki_url = (
            store,
            api,
            set(workflows),
            loki_url,
        )
        self.families = workflows
        self.active_runs, self.active_metrics = {}, ""
        self.last_poll, self.last_history = 0, 0
        self.last_history_progress = 0
        self.errors = 0
        self.cache_errors = 0
        self.history_day = 0
        self.history_runs = None
        self.today_date: dt.date | None = None
        self.today_covered_until = 0.0
        self.today_catchup_windows: collections.deque[tuple[float, float]] = (
            collections.deque()
        )
        self.today_catchup_window: tuple[float, float] | None = None
        self.today_catchup_runs = None
        self.today_catchup_done: dt.date | None = None
        self.last_today_rescan = 0.0
        self.pending_after: tuple[float, int, int] | None = None
        self.metrics = b""
        self.phases = CollectionPhases()

    def selected(self, run):
        return run.get("path", "").split("@", 1)[0].rsplit("/", 1)[-1] in self.workflows

    def poll(self, now):
        with before_deadline(time.monotonic() + POLL_BUDGET_SECONDS, "GitHub poll"):
            active, metrics, today = self._poll_current(now)
        self.active_runs, self.active_metrics = active, metrics
        self.last_poll = time.time()
        self._drain_today_catchup(now, today)

    def _poll_current(self, now):
        active = {}
        for state in ACTIVE_STATES:
            for run in self.api.pages(
                "actions/runs?status=" + state, "workflow_runs", True
            ):
                if self.selected(run):
                    active[run["id"]] = run
        for run_id in self.active_runs.keys() - active.keys():
            run = self.api.get(f"actions/runs/{run_id}")
            if run["status"] == "completed":
                self.store.discover(run, now)
        counts, oldest = collections.Counter(), collections.defaultdict(float)
        running = collections.defaultdict(float)
        current_phases = collections.defaultdict(float)
        for run in active.values():
            workflow = run["path"].split("@", 1)[0].rsplit("/", 1)[-1]
            run_attrs = {
                "workflow": workflow,
                "state": run["status"],
                "event": run["event"] if run["event"] in EVENTS else "other",
            }
            counts[("ci_workflows_active", json.dumps(run_attrs, sort_keys=True))] += 1
            jobs = self.api.pages(
                f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs", "jobs"
            )
            for job in jobs:
                if job["run_attempt"] != run["run_attempt"]:
                    continue
                record = job_record(run, job, self.families[workflow])
                if job["status"] == "completed":
                    self.store.defer_job(record, now)
                    continue
                state = job["status"] if job["status"] in ACTIVE_STATES else "waiting"
                attrs = {k: v for k, v in labels(record).items() if k != "outcome"}
                encoded = json.dumps(attrs, sort_keys=True)
                counts[
                    (
                        "ci_jobs_active",
                        json.dumps(attrs | {"state": state}, sort_keys=True),
                    )
                ] += 1
                if state != "in_progress" and timestamp(job.get("created_at")):
                    oldest[encoded] = max(
                        oldest[encoded], now - timestamp(job["created_at"])
                    )
                if state == "in_progress" and timestamp(job.get("started_at")):
                    running[encoded] = max(
                        running[encoded], now - timestamp(job["started_at"])
                    )
                    steps = job.get("steps") or []
                    current = next(
                        (s for s in steps if s.get("status") == "in_progress"), None
                    )
                    phase_name = "unattributed"
                    phase_start = timestamp(job["started_at"])
                    if current and timestamp(current.get("started_at")):
                        phase_name = phase(current["name"])
                        phase_start = timestamp(current["started_at"])
                    elif steps and all(s.get("status") == "completed" for s in steps):
                        completed = [timestamp(s.get("completed_at")) for s in steps]
                        if all(completed):
                            phase_name, phase_start = "finalizing", max(completed)
                    phase_labels = json.dumps(
                        attrs | {"phase": phase_name}, sort_keys=True
                    )
                    current_phases[phase_labels] = max(
                        current_phases[phase_labels], now - phase_start
                    )
        metrics = "".join(
            exposition(metric, value, json.loads(encoded))
            for (metric, encoded), value in counts.items()
        )
        metrics += "".join(
            exposition(
                "ci_job_oldest_queue_seconds",
                value,
                json.loads(encoded),
            )
            for encoded, value in oldest.items()
        )
        metrics += "".join(
            exposition("ci_job_oldest_execution_seconds", value, json.loads(encoded))
            for encoded, value in running.items()
        )
        metrics += "".join(
            exposition("ci_job_current_phase_age_seconds", value, json.loads(encoded))
            for encoded, value in current_phases.items()
        )
        today = dt.datetime.fromtimestamp(now, UTC).date()
        today_start = dt.datetime(
            today.year, today.month, today.day, tzinfo=UTC
        ).timestamp()
        today_end = today_start + 86399
        if self.today_date != today:
            self.today_date = today
            self.today_covered_until = 0.0
            self.today_catchup_windows.clear()
            self.today_catchup_window = None
            self.today_catchup_runs = None
            self.today_catchup_done = None
            self.last_today_rescan = 0.0
        if self.last_poll > 0:
            recent_start = max(
                today_start,
                now - POLL_RECENT_WINDOW_SECONDS,
                self.last_poll - POLL_RECENT_OVERLAP_SECONDS,
            )
        else:
            recent_start = max(today_start, now - POLL_RECENT_WINDOW_SECONDS)
        recent_end = min(today_end, max(recent_start, math.ceil(now)))

        def iso_utc(ts: float) -> str:
            return (
                dt.datetime.fromtimestamp(int(ts), UTC)
                .isoformat()
                .replace("+00:00", "Z")
            )

        for run in self.api.runs(
            iso_utc(recent_start), iso_utc(recent_end), conditional=False
        ):
            if self.selected(run):
                self.store.discover(run, now)

        gap_start = max(today_start, self.today_covered_until)
        if recent_start > gap_start:
            self.today_catchup_done = None
            self.today_catchup_windows.append((gap_start, recent_start))
        elif recent_start <= today_start and self.today_catchup_done != today:
            self.today_catchup_done = today
            self.last_today_rescan = now
        elif (
            recent_start > today_start
            and self.today_catchup_done == today
            and not self.today_catchup_windows
            and self.today_catchup_runs is None
            and now - self.last_today_rescan >= TODAY_RESCAN_INTERVAL_SECONDS
        ):
            # Periodically rescan earlier same-day creation intervals so short reruns
            # of morning runs are rediscovered within the 5-minute target without
            # blocking foreground polls on busy days.
            self.today_catchup_done = None
            self.today_catchup_windows.append((today_start, recent_start))
        self.today_covered_until = max(self.today_covered_until, recent_end)
        return active, metrics, today

    def _drain_today_catchup(self, now, today):
        if self.api.remaining < 2000 or (
            self.today_catchup_runs is None and not self.today_catchup_windows
        ):
            return

        def iso_utc(ts: float) -> str:
            return (
                dt.datetime.fromtimestamp(int(ts), UTC)
                .isoformat()
                .replace("+00:00", "Z")
            )

        started = time.monotonic()
        soft_deadline = started + TODAY_CATCHUP_BUDGET_SECONDS
        hard_deadline = started + TODAY_CATCHUP_BUDGET_SECONDS * 2
        try:
            with before_deadline(hard_deadline, "GitHub today catchup"):
                while time.monotonic() < soft_deadline and self.api.remaining >= 2000:
                    if self.today_catchup_runs is None:
                        if not self.today_catchup_windows:
                            break
                        self.today_catchup_window = self.today_catchup_windows.popleft()
                        self.today_catchup_runs = iter(
                            self.api.runs(
                                iso_utc(self.today_catchup_window[0]),
                                iso_utc(self.today_catchup_window[1]),
                                conditional=False,
                            )
                        )
                    try:
                        run = next(self.today_catchup_runs)
                    except StopIteration:
                        self.today_catchup_runs = None
                        self.today_catchup_window = None
                        if not self.today_catchup_windows:
                            self.today_catchup_done = today
                            self.last_today_rescan = now
                            break
                        continue
                    if self.selected(run):
                        self.store.discover(run, now)
        except CollectionBudgetExceeded:
            # Defer slow catchup requests without failing foreground poll or active metrics.
            # Subdivide interrupted windows so retries make forward progress instead of
            # repeating page 1 indefinitely.
            if self.today_catchup_window is not None:
                start_ts, end_ts = self.today_catchup_window
                if int(end_ts) - int(start_ts) > 1:
                    mid_ts = float(int((start_ts + end_ts) // 2))
                    self.today_catchup_windows.appendleft((mid_ts, end_ts))
                    self.today_catchup_windows.appendleft((start_ts, mid_ts))
                else:
                    self.today_catchup_windows.appendleft(self.today_catchup_window)
            self.today_catchup_runs = None
            self.today_catchup_window = None
        except Exception:
            if self.today_catchup_window is not None:
                self.today_catchup_windows.appendleft(self.today_catchup_window)
            self.today_catchup_runs = None
            self.today_catchup_window = None
            raise

    def history(self, now, days=90, windows=30):
        today = dt.datetime.fromtimestamp(now, UTC).date()
        deadline = time.time() + 10
        for _ in range(windows):
            next_day = self.history_day % days + 1
            if self.history_runs is None:
                day = (today - dt.timedelta(days=next_day)).isoformat()
                self.history_runs = iter(
                    self.api.runs(day + "T00:00:00Z", day + "T23:59:59Z")
                )
            while True:
                if time.time() >= deadline or self.api.remaining < 2000:
                    return
                try:
                    run = next(self.history_runs)
                except StopIteration:
                    self.history_runs = None
                    self.last_history_progress = time.time()
                    break
                except Exception:
                    self.history_runs = None
                    raise
                if self.selected(run):
                    self.store.discover(run, now)
                self.last_history_progress = time.time()
            self.history_day = next_day
            if self.history_day == days:
                self.last_history = time.time()

    def collect_job(self, record, deadline: float):
        if self.store.db.execute(
            "SELECT 1 FROM jobs WHERE job_id=?", (record["job_id"],)
        ).fetchone():
            return
        log = None
        reason = "not_a_build"
        if any(k in record["durations"] for k in ("build", "build_and_publish")):
            reason = "collection_budget"
            if time.monotonic() < deadline:
                reason = "logs_unavailable"
                try:
                    with before_deadline(deadline, "GitHub build log download"):
                        log = self.api.log(record["job_id"])
                except CollectionBudgetExceeded:
                    reason = "collection_budget"
                except (
                    OSError,
                    http.client.HTTPException,
                    GitHubError,
                    GitHubQuotaError,
                ) as error:
                    if isinstance(error, urllib.error.HTTPError):
                        error.close()
                    reason = "download_failed"
                if log is None:
                    self.cache_errors += 1
        cache = cache_evidence(log or "")
        if cache["state"] == "unknown":
            cache["reason"] = reason
        self.store.save_job(record, cache)

    @staticmethod
    def _attempt_completed_at(run, completed_jobs, pending):
        timestamps = [
            stamp
            for value in (
                run.get("updated_at"),
                *(job.get("completed_at") for job in completed_jobs),
            )
            if (stamp := timestamp(value)) is not None
        ]
        if timestamps:
            return max(timestamps)
        return pending["priority"]

    def collect_attempt(self, pending, deadline: float):
        with before_deadline(deadline, "GitHub attempt metadata"):
            try:
                run = self.api.get(
                    f"actions/runs/{pending['run_id']}/attempts/{pending['attempt']}"
                )
            except GitHubError as error:
                if error.status not in (404, 410):
                    raise
                with self.store.db:
                    self.store.db.execute(
                        "UPDATE attempts SET state='unavailable' WHERE run_id=? AND attempt=?",
                        (pending["run_id"], pending["attempt"]),
                    )
                return
            run = {k: run.get(k) for k in RUN_FIELDS}
            if run["status"] != "completed":
                raise RuntimeError("Attempt has not reached its terminal state")
            jobs = list(
                self.api.pages(
                    f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs",
                    "jobs",
                )
            )
        jobs = [j for j in jobs if j["run_attempt"] == run["run_attempt"]]
        completed_jobs = [j for j in jobs if j["status"] == "completed"]
        nonterminal_jobs = [j for j in jobs if j["status"] != "completed"]
        workflow = run["path"].split("@", 1)[0].rsplit("/", 1)[-1]
        for job in completed_jobs:
            if time.monotonic() >= deadline:
                return
            self.collect_job(job_record(run, job, self.families[workflow]), deadline)
        if nonterminal_jobs:
            completed_at = self._attempt_completed_at(run, completed_jobs, pending)
            if (
                completed_at is None
                or time.time() - completed_at < NONTERMINAL_JOB_GRACE_SECONDS
            ):
                raise RuntimeError("Completed run still has nonterminal jobs")
            print(
                json.dumps(
                    {
                        "event": "ci_attempt_stale_nonterminal_jobs_skipped",
                        "level": "warning",
                        "run_id": run["id"],
                        "attempt": run["run_attempt"],
                        "workflow": workflow,
                        "stale_nonterminal_job_count": len(nonterminal_jobs),
                        "stale_nonterminal_job_ids": [
                            j["id"] for j in nonterminal_jobs
                        ],
                        "stale_nonterminal_statuses": sorted(
                            {j.get("status") or "unknown" for j in nonterminal_jobs}
                        ),
                    }
                ),
                flush=True,
            )
        self.store.finish(run, completed_jobs)

    def collect_pending(self, deadline: float):
        while time.monotonic() < deadline:
            pending = self.store.pending(
                include_backfill=self.api.remaining >= 2000, after=self.pending_after
            )
            job = self.store.pending_job()
            if job is not None and (
                pending is None
                or pending["priority"] < self.store.installed_at
                or job["priority"] < pending["priority"]
            ):
                self.collect_job(json.loads(job["record"]), deadline)
            elif pending is not None:
                try:
                    self.collect_attempt(pending, deadline)
                except Exception:
                    # Retry a blocked attempt without letting it monopolize the next slice.
                    self.pending_after = (
                        pending["priority"],
                        pending["run_id"],
                        pending["attempt"],
                    )
                    raise
                self.pending_after = None
            else:
                break

    def flush(self):
        cutoff = int((time.time() - LOKI_MAX_SAMPLE_AGE_SECONDS) * 1e9)
        with self.store.db:
            self.store.db.execute(
                "INSERT OR IGNORE INTO loki_rejections SELECT id, stamp, labels, line, 'expired_unacknowledged', ? FROM outbox WHERE CAST(stamp AS INTEGER) < ?",
                (time.time(), cutoff),
            )
            self.store.db.execute(
                "DELETE FROM outbox WHERE CAST(stamp AS INTEGER) < ?", (cutoff,)
            )
        rows = self.store.db.execute(
            "SELECT * FROM outbox ORDER BY id LIMIT 100"
        ).fetchall()
        if not rows:
            return
        self.push_records(rows)

    def push_records(self, rows):
        streams = collections.defaultdict(list)
        for row in rows:
            streams[row["labels"]].append([row["stamp"], row["line"]])
        body = json.dumps(
            {
                "streams": [
                    {"stream": json.loads(k), "values": v} for k, v in streams.items()
                ]
            }
        ).encode()
        request = urllib.request.Request(
            self.loki_url,
            data=body,
            headers={"Content-Type": "application/json", "X-Scope-OrgID": "anonymous"},
        )
        try:
            with urllib.request.urlopen(request, timeout=15):
                pass
        except urllib.error.HTTPError as error:
            code = error.code
            error.close()
            if code in (400, 413):
                if len(rows) > 1:
                    middle = len(rows) // 2
                    self.push_records(rows[:middle])
                    self.push_records(rows[middle:])
                else:
                    row = rows[0]
                    with self.store.db:
                        self.store.db.execute(
                            "INSERT OR IGNORE INTO loki_rejections VALUES (?, ?, ?, ?, ?, ?)",
                            (
                                row["id"],
                                row["stamp"],
                                row["labels"],
                                row["line"],
                                f"loki_http_{code}",
                                time.time(),
                            ),
                        )
                        self.store.db.execute(
                            "DELETE FROM outbox WHERE id=?", (row["id"],)
                        )
                return
            raise RuntimeError(f"Loki ingestion returned HTTP {code}") from None
        with self.store.db:
            self.store.db.executemany(
                "DELETE FROM outbox WHERE id=?", [(r["id"],) for r in rows]
            )

    def refresh(self):
        now = time.time()
        metrics = self.store.render(now) + self.active_metrics
        for name, value in {
            "last_poll_timestamp_seconds": self.last_poll,
            "last_history_scan_timestamp_seconds": self.last_history,
            "last_history_progress_timestamp_seconds": self.last_history_progress,
            "collection_errors_total": self.errors,
            "cache_errors_total": self.cache_errors,
            "github_rate_limit_remaining": self.api.remaining,
            "backfill_complete": int(
                self.last_history > 0
                and not self.store.db.execute(
                    "SELECT 1 FROM attempts WHERE state='pending' AND priority<? LIMIT 1",
                    (self.store.installed_at,),
                ).fetchone()
            ),
        }.items():
            metrics += exposition("ci_observability_" + name, value)
        self.metrics = metrics.encode()

    def failure(self, error):
        self.errors += 1
        print(
            json.dumps(
                {
                    "event": "ci_collection_failed",
                    "error_type": type(error).__name__,
                    "message": str(error)
                    if isinstance(error, RuntimeError)
                    else "Collection request failed",
                }
            ),
            flush=True,
        )

    def render_metrics(self):
        # The HTTP thread must not touch SQLite or refresh cached GitHub facts.
        return self.metrics + self.phases.render().encode()

    def run(self):
        audit_enabled = bool(os.environ.get("CI_AUDIT_DATABASE_URL"))
        while True:
            begin = time.time()
            if audit_enabled:
                # Reserve the minimum sleep.
                audit_deadline = time.monotonic() + COLLECTION_INTERVAL_SECONDS - 1
            try:
                with self.phases.track("poll"):
                    self.poll(begin)
                with self.phases.track("refresh"):
                    self.refresh()
                with self.phases.track("pending_live"):
                    self.collect_pending(time.monotonic() + 20)
            except Exception as error:
                self.failure(error)
            try:
                with self.phases.track("history"):
                    self.history(begin)
            except Exception as error:
                self.failure(error)
            try:
                with self.phases.track("pending_backfill"):
                    self.collect_pending(time.monotonic() + 10)
                with self.phases.track("prune"), self.store.db:
                    self.store.db.execute(
                        "DELETE FROM jobs WHERE completed < ?",
                        (begin - JOB_RETENTION_SECONDS,),
                    )
            except Exception as error:
                self.failure(error)
            try:
                with self.phases.track("loki"):
                    loki_deadline = time.monotonic() + LOKI_FLUSH_BUDGET_SECONDS
                    with before_deadline(loki_deadline, "Loki outbox flush"):
                        while (
                            time.monotonic() < loki_deadline
                            and self.store.db.execute(
                                "SELECT 1 FROM outbox LIMIT 1"
                            ).fetchone()
                        ):
                            self.flush()
            except Exception as error:
                self.failure(error)
            with self.phases.track("refresh"):
                self.refresh()
            if audit_enabled:
                run_ci_audit(audit_deadline)
            with self.phases.track("sleep"):
                time.sleep(max(1, COLLECTION_INTERVAL_SECONDS - (time.time() - begin)))


def main():
    root = pathlib.Path(os.environ.get("CI_STATE_DIR", "/data"))
    if sys.argv[1:] == ["--project-ci-audit"]:
        project_ci_audit(root / "ci.sqlite3", os.environ.get("CI_AUDIT_DATABASE_URL"))
        return
    root.mkdir(parents=True, exist_ok=True)
    workflows = json.loads(
        pathlib.Path(
            os.environ.get("CI_WORKFLOWS_FILE", "/app/workflows.json")
        ).read_text()
    )
    collector = Collector(
        Store(root / "ci.sqlite3"),
        GitHub(os.environ["GITHUB_TOKEN"]),
        workflows,
        os.environ["LOKI_PUSH_URL"],
    )
    collector.refresh()
    server = http.server.ThreadingHTTPServer(
        ("0.0.0.0", 9101), metrics_handler(collector)
    )

    def serve_metrics():
        # Keep the collection alarm on the main thread, even during a scrape.
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGALRM})
        server.serve_forever()

    threading.Thread(target=serve_metrics, daemon=True).start()
    collector.run()


def metrics_handler(collector):
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/metrics":
                body = collector.render_metrics()
                content_type = "text/plain; version=0.0.4; charset=utf-8"
            elif self.path in ("/healthz", "/readyz"):
                body, content_type = b"ok\n", "text/plain"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            return

    return Handler


if __name__ == "__main__":
    main()
