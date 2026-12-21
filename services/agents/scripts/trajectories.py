#!/usr/bin/env python3
"""Inspect Agents Shell tool and job receipts in Loki without exporting payloads."""

import argparse
import hashlib
import itertools
import json
import re
import subprocess
import time
from collections import Counter, defaultdict
from datetime import UTC, datetime
from urllib.parse import urlencode

PROXY = "/api/v1/namespaces/observability/services/http:observability-loki-v3-gateway:80/proxy/loki/api/v1/query_range"
QUERY = '{namespace="agents",container="agents-shell"} |= `"msg":"agents-shell audit"` |~ `"event":"(tool_call_started|tool_call_finished|shell_job_finished)"`'
PAGE = 1000
FIXES = {
    "CAPACITY_BUSY": "Honor retryAfterMs with the same request key and bound concurrent submissions.",
    "IDEMPOTENCY_CONFLICT": "Bind each request key to one immutable command, cwd and session. Reconcile the earlier job first.",
    "REPO_SESSION_FORBIDDEN": "Use the returned session ID under the same authenticated identity.",
    "KUBECTL_REQUIRES_ADMIN": "Check the operation against the tool policy and authorized scope before retrying.",
    "SHUTTING_DOWN": "Check pod replacement and reconcile the last receipt before resubmitting.",
    "capture_gap": "Check audit frame admission, log delivery and time boundaries before drawing conclusions.",
    "timeout": "Check elapsed time and progress. Split long work and resume with read.",
    "cursor": "Pair the opaque cursor with its original job and stream offsets.",
    "dirty_session": "Review session status and preserve pending changes before closing.",
    "denied": "Check scopes and target identity. Do not retry with broader permissions.",
    "unknown_session": "Verify the session still exists after workspace replacement before resuming work.",
    "patch_context": "Read the target range at the current session HEAD, then rebuild only the mismatched hunk.",
    "unknown_column": "Use target_probe with postgres to verify the database, schema, table and columns before writing SQL.",
    "connection_refused": "Check the destination port, endpoint and listener before retrying.",
    "patch_failed": "Refresh the target file and compare patch context against the session HEAD.",
    "missing_executable": "Check runtime_doctor locally or target_probe in the actual pod and container.",
    "error": "Inspect this tool call in private Grafana for input validation or service errors.",
    "failed": "Review the exit status and stderr in Grafana. Some commands use nonzero exits for expected results.",
}


def query(start, end, subject=None):
    selector = QUERY
    if subject is not None:
        if not re.fullmatch("[a-f0-9]{64}", subject):
            raise ValueError("Invalid subject hash")
        selector += f' |= `"subjectHash":"{subject}"`'

    params = urlencode(
        {
            "query": selector,
            "start": start,
            "end": end,
            "limit": PAGE,
            "direction": "forward",
        }
    )
    response = subprocess.run(
        [
            "kubectl",
            "--context",
            "in-cluster" if subject else "galactic-lan",
            "-n",
            "observability",
            "--request-timeout=40s",
            "get",
            "--raw",
            PROXY + "?" + params,
        ],
        capture_output=True,
        check=False,
        timeout=45,
    )
    if response.returncode:
        raise RuntimeError(
            "Loki query failed. Check access to the observability service proxy and the time range."
        )
    data = json.loads(response.stdout)
    if (
        data.get("status") != "success"
        or data.get("warnings")
        or data["data"]["resultType"] != "streams"
    ):
        raise RuntimeError("Loki did not return a complete stream response")
    return sorted(
        (int(t), line)
        for stream in data["data"]["result"]
        for t, line in stream["values"]
    )


def frames(start, end, subject=None):
    # Re-read the last timestamp. Loki can split a timestamp across streams.
    for _ in range(100):
        page = query(start, end, subject)
        if len(page) < PAGE:
            yield from (json.loads(line) for _, line in page)
            return
        boundary = page[-1][0]
        if boundary <= start:
            raise RuntimeError(
                "Too many frames at one timestamp. Refusing a partial report."
            )
        for ts, line in page:
            if ts < boundary:
                yield json.loads(line)
        start = boundary
    raise RuntimeError("Query exceeded 100 pages. Shorten the window.")


def own_frames(rows, subject):
    # A matching substring in a payload is never proof of ownership.
    for row in rows:
        if (
            row.get("subjectHash") == subject
            and row.get("tool") != "inspect_trajectories"
        ):
            yield row


def events(rows, gaps):
    parts = {}
    seen = set()
    for row in rows:
        if row.get("schemaVersion") != 2 or row.get("msg") != "agents-shell audit":
            gaps["unknown_schema"] += 1
            continue
        key = (row["subjectHash"], row["eventId"])
        if key in seen:
            continue
        if "fragmentCount" in row:
            count = row["fragmentCount"]
            group = parts.setdefault(key, {})
            group[row["fragmentIndex"]] = row["payloadFragment"]
            if len(group) < count:
                continue
            parts.pop(key)
            if set(group) != set(range(count)):
                raise ValueError("Invalid audit fragment index")
            raw = "".join(group[i] for i in range(count))
            if len(raw.encode()) != row["payloadBytes"]:
                gaps["byte_mismatch"] += 1
                continue
            payload = json.loads(raw)
        else:
            payload = row["payload"]
        seen.add(key)
        yield row, payload
    gaps["missing_fragments"] += len(parts)


def reason(tool, outcome, result):
    if outcome not in ("failed", "error"):
        return None
    if isinstance(result, list):
        text = " ".join(item.get("text", "") for item in result).lower()
        if "unknown repo" in text:
            return "unknown_session"
        if "cursor" in text:
            return "cursor"
        if "uncommitted changes" in text:
            return "dirty_session"
    elif isinstance(result, dict):
        if result.get("code") in FIXES:
            return result["code"]
        stderr = str(result.get("stderr", "")).lower()
        if tool == "apply_patch" and "hunk" in stderr and "match" in stderr:
            return "patch_context"
        if "column" in stderr and "does not exist" in stderr:
            return "unknown_column"
        if "connection refused" in stderr:
            return "connection_refused"
        if "executable file not found" in stderr:
            return "missing_executable"
    return outcome


def collect(rows, gaps):
    calls = {}
    for frame, payload in events(rows, gaps):
        event = frame["event"]
        owner = frame["subjectHash"]
        cid = frame.get("toolCallId")
        if not owner or not cid:
            gaps["uncorrelated"] += 1
            continue
        # Keep only the receipt fields. Never retain arguments, output or user labels.
        call = calls.setdefault(
            (owner, cid),
            {
                "tool": frame["tool"],
                "at": frame["ts"],
                "version": frame.get("catalogVersion", "unknown"),
            },
        )
        call["at"] = min(call["at"], frame["ts"])
        call["gap"] = call.get("gap", False) or bool(frame.get("captureIncomplete"))
        if frame.get("payloadTruncated"):
            call["gap"] = True
            continue
        if event == "tool_call_started":
            call["started"] = True
            data = payload.get("arguments") or {}
            if payload.get("authorized") is False:
                call["denied"] = True
        elif event == "tool_call_finished":
            outcome = payload.get("outcome", "unknown")
            call["reply"] = outcome
            call["ms"] = round(payload.get("durationMs", 0))
            result = payload.get("result")
            call["issue"] = reason(call["tool"], outcome, result)
            data = result if isinstance(result, dict) else {}
        elif event == "shell_job_finished":
            data = payload
            call["job_ms"] = round(data["durationMs"])
            call["job_status"] = data["status"]
            call["finished_at"] = frame["ts"]
            call["job_exit"] = data.get("exitCode")
        else:
            continue
        for field in ("sessionId", "jobId"):
            if isinstance(data.get(field), str):
                call[field] = data[field]
        if (
            event == "tool_call_started"
            and call["tool"]
            in (
                "inspect_agent_run",
                "get_agent_run",
                "get_agent_run_logs",
                "cancel_agent_run",
            )
            and data.get("name")
        ):
            call["run"] = json.dumps([data.get("namespace"), data["name"]])
        if event != "tool_call_started":
            call["gap"] |= bool(
                data.get("auditErrors")
                or data.get("captureIncomplete")
                or data.get("outputCaptureError")
            )
            if event == "tool_call_finished":
                call["exit"] = data.get("exitCode")
                if data.get("state") == "cancelled":
                    call["cancelled"] = True
                call["timed_out"] = data.get("timedOut") or (
                    call["tool"] == "exec" and data.get("state") == "timed_out"
                )
    return calls


def summarize(rows, trace=None, listing=False):
    gaps = Counter()
    calls = collect(rows, gaps)
    sessions = {
        (owner, c["jobId"]): c["sessionId"]
        for (owner, _), c in calls.items()
        if c.get("jobId") and c.get("sessionId")
    }
    timelines = defaultdict(list)
    groups = defaultdict(list)
    for (owner, cid), c in sorted(calls.items(), key=lambda pair: pair[1]["at"]):
        session = c.get("sessionId") or sessions.get((owner, c.get("jobId")))
        if session:
            kind, identity = "session", session
        elif "run" in c:
            kind, identity = "run", c["run"]
        elif c.get("jobId"):
            kind, identity = "job", c["jobId"]
        else:
            kind, identity = "call", cid
        key = hashlib.sha256(json.dumps([owner, kind, identity]).encode()).hexdigest()[
            :16
        ]
        tool = c["tool"]
        issue = c.get("issue")
        exit_code = c.get("job_exit", c.get("exit"))
        if not c.get("started") or "reply" not in c:
            gaps["unpaired_calls"] += 1
        if c["gap"]:
            gaps["capture_gap"] += 1
        if c.get("denied"):
            issue = "denied"
        elif c.get("job_status") == "timed_out" or c.get("timed_out"):
            issue = "timeout"
        elif c.get("job_status") == "exited" and exit_code != 0 and issue is None:
            issue = "failed"
        if issue == "failed":
            if exit_code == 127:
                issue = "missing_executable"
            elif tool == "apply_patch":
                issue = "patch_failed"
        if c.get("job_status") == "cancelled" or c.get("cancelled"):
            issue = None
        job_key = (
            hashlib.sha256(json.dumps([owner, c["jobId"]]).encode()).hexdigest()[:16]
            if c.get("jobId")
            else None
        )
        item = {
            "trace": key,
            "catalog_version": c["version"],
            "job_key": job_key,
            "finished_at": c.get("finished_at"),
            "start_seen": bool(c.get("started")),
            "kind": kind,
            "at": c["at"],
            "tool": tool,
            "toolCallId": cid,
            "reply": c.get("reply", "missing"),
            "reply_ms": c.get("ms"),
            "job": c.get("job_status"),
            "job_ms": c.get("job_ms"),
            "exit": exit_code,
            "capture_gap": c["gap"],
            "issue": issue,
        }
        timelines[key].append(item)
        if issue:
            groups[tool, issue].append(item)
        if c["gap"]:
            groups[tool, "capture_gap"].append(item)
    if listing:
        return {
            "gaps": gaps,
            "traces": [
                {
                    "trace": k,
                    "kind": items[0]["kind"],
                    "first": items[0]["at"],
                    "last_call": items[-1]["at"],
                    "calls": len(items),
                    "issues": Counter(i["issue"] for i in items if i["issue"]),
                }
                for k, items in timelines.items()
            ],
        }
    if trace:
        if trace not in timelines:
            trace = next(
                (
                    k
                    for k, items in timelines.items()
                    if any(i["toolCallId"] == trace for i in items)
                ),
                None,
            )
        if trace not in timelines:
            raise RuntimeError("Trace not present in this window")
        return {"gaps": gaps, "timeline": timelines[trace]}
    # Adjacency is a debugging lead. Parallel calls may be unrelated.
    for timeline in timelines.values():
        for current, following in itertools.pairwise(timeline):
            current["next_tool"] = following["tool"]
    fixes = []
    for (tool, issue), items in groups.items():
        affected = len({i["trace"] for i in items if i["kind"] == "session"})
        by_trace = Counter(i["trace"] for i in items)
        fixes.append(
            {
                "tool": tool,
                "repeat_calls": len(items) - len(by_trace),
                "next_tools": Counter(
                    i["next_tool"] for i in items if "next_tool" in i
                ),
                "issue": issue,
                "calls": len(items),
                "sessions": affected,
                "example": by_trace.most_common(1)[0][0],
                "next_check": FIXES[issue],
            }
        )
    fixes.sort(
        key=lambda f: (
            f["issue"] in ("failed", "error"),
            -f["calls"],
            -f["sessions"],
            f["tool"],
            f["issue"],
        )
    )
    return {
        "gaps": gaps,
        "calls": len(calls),
        "tool_calls": Counter(c["tool"] for c in calls.values()),
        "catalog_versions": Counter(c["version"] for c in calls.values()),
        "traces": Counter(items[0]["kind"] for items in timelines.values()),
        "replies": Counter(c.get("reply", "missing") for c in calls.values()),
        "jobs": Counter(c["job_status"] for c in calls.values() if "job_status" in c),
        "fixes": fixes,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hours", type=int, default=1, help="look back 1 to 24 hours")
    parser.add_argument(
        "--end",
        type=int,
        default=int(time.time()),
        help="exclusive Unix timestamp in seconds",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--trace", help="show one trace by key or toolCallId from the same window"
    )
    mode.add_argument(
        "--list", action="store_true", help="list all traces in this window"
    )
    parser.add_argument("--subject-hash", help=argparse.SUPPRESS)
    parser.add_argument("--offset", type=int, default=0)
    args = parser.parse_args()
    if not 1 <= args.hours <= 24:
        parser.error("use 1 to 24 hours")
    context = subprocess.check_output(
        ["kubectl", "config", "current-context"], text=True
    ).strip()
    expected = "in-cluster" if args.subject_hash is not None else "galactic-lan"
    if context != expected:
        parser.error(f"expected {expected}, no query sent")
    start = args.end - 3600 * args.hours
    try:
        rows = frames(start * 10**9, args.end * 10**9, args.subject_hash)
        if args.subject_hash is not None:
            rows = own_frames(rows, args.subject_hash)
        result = summarize(rows, args.trace, args.list)
        if args.subject_hash is not None:
            field = "timeline" if args.trace else "traces" if args.list else "fixes"
            entries = result[field]
            stop = args.offset + 25
            result[field] = entries[args.offset : stop]
            result["nextOffset"] = stop if stop < len(entries) else None
    except (
        KeyError,
        ValueError,
        TypeError,
        RuntimeError,
        subprocess.TimeoutExpired,
    ) as exc:
        parser.error(
            str(exc)
            if isinstance(exc, RuntimeError)
            else "invalid or incomplete Loki response"
        )
    print(
        json.dumps(
            {
                "start": datetime.fromtimestamp(start, UTC).isoformat(),
                "end": args.end,
                "hours": args.hours,
                **result,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
