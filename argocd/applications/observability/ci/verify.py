"""Read-only runtime receipt comparing durable records with GitHub and Loki."""

import argparse
import datetime as dt
import json
import os
import sqlite3
import time
import urllib.parse
import urllib.request

from collector import REPOSITORY, GitHub


def epoch(value):
    if not value or value.startswith("0001-"):
        return None
    return dt.datetime.fromisoformat(value).timestamp()


def query(url, parameters):
    request = urllib.request.Request(
        url + "?" + urllib.parse.urlencode(parameters),
        headers={"X-Scope-OrgID": "anonymous"},
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def verify(run_id, attempt):
    api = GitHub(os.environ["GITHUB_TOKEN"])
    db = sqlite3.connect("file:/data/ci.sqlite3?mode=ro", uri=True)
    jobs = [
        j
        for j in api.pages(f"actions/runs/{run_id}/attempts/{attempt}/jobs", "jobs")
        if j["run_attempt"] == attempt
    ]
    actual = {
        row[0]: json.loads(row[1])
        for row in db.execute(
            "SELECT job_id, record FROM jobs WHERE run_id=? AND attempt=?",
            (run_id, attempt),
        )
    }
    if set(actual) != {j["id"] for j in jobs}:
        raise RuntimeError("The stored job set differs from the GitHub attempt")
    receipt = []
    for job in jobs:
        record = actual[job["id"]]
        created, started, completed = (
            epoch(job.get(key)) for key in ("created_at", "started_at", "completed_at")
        )
        assigned = bool(job.get("runner_name"))
        queue_end = started if assigned else completed
        expected_queue = (
            max(0, queue_end - created)
            if queue_end is not None and created is not None
            else None
        )
        expected_execution = (
            max(0, completed - started)
            if assigned and started is not None and completed is not None
            else None
        )
        if (
            record["durations"].get("queue") != expected_queue
            or record["durations"].get("execution") != expected_execution
        ):
            raise RuntimeError(
                "Stored queue or execution duration differs from GitHub timestamps"
            )
        if record["github_conclusion"] != (job["conclusion"] or "unknown"):
            raise RuntimeError("Stored outcome differs from the GitHub job")
        receipt.append(
            {
                k: record[k]
                for k in (
                    "job_id",
                    "architecture",
                    "runner_pool",
                    "outcome",
                    "durations",
                    "cache_state",
                    "collection_mode",
                    "collection_delay_seconds",
                )
            }
        )
    loki = query(
        "http://observability-loki-loki-distributed-gateway.observability.svc.cluster.local/loki/api/v1/query_range",
        {
            "query": '{service="ci-observability",kind="job"} | json '
            f'| run_id="{run_id}" | attempt="{attempt}"',
            "start": str(int((time.time() - 86400) * 1e9)),
            "end": str(time.time_ns()),
            "limit": "5000",
        },
    )
    loki_ids = {
        json.loads(line)["job_id"]
        for stream in loki["data"]["result"]
        for _, line in stream["values"]
    }
    if loki_ids != set(actual):
        raise RuntimeError("Loki records do not match the complete GitHub attempt")
    mimir = query(
        "http://observability-mimir-gateway.observability.svc.cluster.local/prometheus/api/v1/query",
        {"query": "time() - max(ci_observability_last_poll_timestamp_seconds)"},
    )
    results = mimir["data"]["result"]
    if not results or float(results[0]["value"][1]) > 180:
        raise RuntimeError("Mimir does not show a fresh collector poll")
    db.close()
    return {
        "run_id": run_id,
        "attempt": attempt,
        "github_jobs_match": True,
        "loki_jobs_match": True,
        "mimir_poll_fresh": True,
        "jobs": receipt,
    }


def verify_audit_day(day):
    import psycopg

    start = dt.datetime.combine(day, dt.time(), dt.UTC)
    end = start + dt.timedelta(days=1)
    if end > dt.datetime.now(dt.UTC):
        raise RuntimeError("Use a closed UTC day")
    with open(
        os.environ.get("CI_WORKFLOWS_FILE", "/app/workflows.json"), encoding="utf-8"
    ) as workflows:
        enrolled = json.load(workflows)
    expected, running = {}, []
    api = GitHub(os.environ["GITHUB_TOKEN"])
    for run in api.runs(start.isoformat(), end.isoformat(), conditional=False):
        workflow = run["path"].split("@", 1)[0].rsplit("/", 1)[-1]
        created_at = dt.datetime.fromisoformat(run["created_at"])
        if not (
            start <= created_at < end
            and run["head_branch"] == "main"
            and run["event"] == "push"
            and workflow in enrolled
        ):
            continue
        if run["status"] == "completed":
            # GitHub can report different timestamps for the run and the exact attempt.
            attempt = api.get(f"actions/runs/{run['id']}/attempts/{run['run_attempt']}")
            expected[run["id"]] = (
                workflow,
                attempt["head_sha"],
                attempt["conclusion"],
                dt.datetime.fromisoformat(attempt["updated_at"]),
            )
        else:
            running.append(run["id"])
    if not expected:
        raise RuntimeError(
            "GitHub has no completed enrolled pushes in the selected window"
        )

    try:
        with psycopg.connect(
            os.environ["CI_AUDIT_DATABASE_URL"],
            connect_timeout=5,
            options="-c default_transaction_read_only=on -c statement_timeout=5000",
        ) as db:
            rows = db.execute(
                """SELECT run_id, workflow_name, head_sha, conclusion,
                          updated_at, synced_at
                   FROM ci_audit.workflow_runs
                   WHERE repository = %s AND head_branch = 'main' AND event = 'push'
                     AND status = 'completed' AND created_at >= %s AND created_at < %s
                     AND run_id <> ALL(%s)""",
                (REPOSITORY, start, end, running),
            ).fetchall()
    except psycopg.Error as error:
        raise RuntimeError(f"CI SQL read failed ({type(error).__name__})") from None
    actual = {row[0]: row[1:5] for row in rows}
    if actual != expected:
        missing = sorted(expected.keys() - actual.keys())
        unexpected = sorted(actual.keys() - expected.keys())
        changed = sorted(
            run_id
            for run_id in expected.keys() & actual.keys()
            if expected[run_id] != actual[run_id]
        )
        raise RuntimeError(
            f"GitHub and CI SQL differ. Missing: {missing}. "
            f"Unexpected: {unexpected}. Changed: {changed}."
        )
    return {
        "utc_day": day.isoformat(),
        "matched_completed_main_pushes": len(rows),
        "matching_run_ids": sorted(actual),
        "excluded_active_runs": sorted(set(running)),
        "latest_github_update": max(row[4] for row in rows).isoformat(),
        "latest_projection_sync": max(row[5] for row in rows).isoformat(),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("run_id", type=int, nargs="?")
    parser.add_argument("attempt", type=int, nargs="?")
    parser.add_argument("--audit-day", type=dt.date.fromisoformat)
    args = parser.parse_args()
    if args.audit_day is not None and args.run_id is None:
        result = verify_audit_day(args.audit_day)
    elif (
        args.audit_day is None and args.run_id is not None and args.attempt is not None
    ):
        result = verify(args.run_id, args.attempt)
    else:
        parser.error("supply run_id and attempt, or --audit-day YYYY-MM-DD")
    print(json.dumps(result, indent=2))
