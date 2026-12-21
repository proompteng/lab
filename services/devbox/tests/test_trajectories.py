import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "agents/scripts"))
import trajectories as audit


def event(event_id, kind, payload, call="a", owner="first", tool="exec"):
    return {
        "msg": "agents-shell audit",
        "schemaVersion": 2,
        "eventId": event_id,
        "subjectHash": owner,
        "tool": tool,
        "toolCallId": call,
        "event": kind,
        "ts": f"2026-12-20T00:00:0{event_id}Z",
        "payload": payload,
    }


def split(row):
    meta = row.copy()
    text = json.dumps(meta.pop("payload"), ensure_ascii=False)
    return [
        {
            **meta,
            "fragmentIndex": index,
            "fragmentCount": 2,
            "payloadBytes": len(text.encode()),
            "payloadFragment": part,
        }
        for index, part in enumerate((text[:12], text[12:]))
    ]


class Trajectories(unittest.TestCase):
    def test_caller_filter_precedes_fragment_join_and_ignores_self(self):
        first = event(1, "tool_call_started", {"arguments": {"sessionId": "private"}})
        other = event(
            2,
            "tool_call_finished",
            {"outcome": "failed", "result": {"stdout": "first"}},
            owner="second",
        )
        own = event(3, "tool_call_finished", {"outcome": "succeeded"})
        probe = event(4, "tool_call_started", {}, tool="inspect_trajectories")
        rows = [first, *split(other), own, probe]
        report = audit.summarize(audit.own_frames(rows, "first"))
        self.assertEqual(report["calls"], 1)
        self.assertEqual(report["replies"], {"succeeded": 1})
        self.assertNotIn("private", json.dumps(report))
        self.assertEqual(audit.summarize(audit.own_frames(rows, "third"))["calls"], 0)

    def test_delayed_failure_and_read_in_same_session(self):
        start = event(
            1,
            "tool_call_started",
            {"arguments": {"sessionId": "private", "command": "private"}},
        )
        first, last = split(
            event(
                2,
                "tool_call_finished",
                {
                    "outcome": "running",
                    "durationMs": 12,
                    "result": {"jobId": "private-job", "stdout": "private λ"},
                },
            )
        )
        read = event(
            3,
            "tool_call_started",
            {"arguments": {"jobId": "private-job"}},
            call="b",
            tool="read",
        )
        done = event(
            4,
            "shell_job_finished",
            {
                "jobId": "private-job",
                "status": "timed_out",
                "exitCode": None,
                "durationMs": 9001,
            },
        )
        reply = event(
            5,
            "tool_call_finished",
            {
                "outcome": "succeeded",
                "result": {"state": "timed_out", "stderr": "private"},
            },
            call="b",
            tool="read",
        )
        rows = [done, last, start, first, last, read, reply, done]
        report = audit.summarize(rows)
        self.assertEqual(report["calls"], 2)
        self.assertEqual(report["tool_calls"], {"exec": 1, "read": 1})
        self.assertEqual(report["catalog_versions"], {"unknown": 2})
        self.assertEqual(report["traces"], {"session": 1})
        self.assertEqual(report["jobs"], {"timed_out": 1})
        self.assertEqual(
            [(f["issue"], f["calls"]) for f in report["fixes"]], [("timeout", 1)]
        )
        detail = audit.summarize(rows, trace=report["fixes"][0]["example"])
        self.assertEqual(detail, audit.summarize(rows, trace="b"))
        a, b = detail["timeline"]
        self.assertEqual((a["reply"], a["job_ms"], b["issue"]), ("running", 9001, None))
        self.assertEqual(a["job_key"], b["job_key"])
        self.assertNotIn(
            "private", json.dumps([detail, report, audit.summarize(rows, listing=True)])
        )

    def test_subjects_and_sessionless_calls_stay_separate(self):
        rows = [
            event(
                1,
                "tool_call_started",
                {"arguments": {"sessionId": "shared"}},
                owner=owner,
            )
            for owner in ("one", "two")
        ]
        rows.extend(
            event(i, "tool_call_finished", {"outcome": "succeeded"}, call=str(i))
            for i in (2, 3)
        )
        report = audit.summarize(rows)
        self.assertEqual(report["traces"], {"session": 2, "call": 2})
        self.assertEqual(report["gaps"]["unpaired_calls"], 4)
        self.assertEqual(report["fixes"], [])

    def test_incomplete_and_corrupt_payloads_are_unverified(self):
        a, b = split(event(1, "tool_call_finished", {"outcome": "succeeded"}))
        other, _ = split(event(2, "tool_call_started", {}))
        rejected = event(3, "shell_job_finished", {"captureIncomplete": True})
        rejected["payloadTruncated"] = True
        report = audit.summarize([a, {**b, "payloadBytes": 0}, other, rejected])
        self.assertEqual(
            report["gaps"],
            {
                "byte_mismatch": 1,
                "missing_fragments": 1,
                "capture_gap": 1,
                "unpaired_calls": 1,
            },
        )
        self.assertEqual(report["fixes"][0]["issue"], "capture_gap")

    def test_distinguish_repeated_issues_from_failing_sessions(self):
        rows = []
        for i in (1, 2):
            rows.append(
                event(
                    i,
                    "tool_call_started",
                    {"arguments": {"sessionId": "private"}},
                    call=str(i),
                    tool="apply_patch",
                )
            )
            rows.append(
                event(
                    i + 2,
                    "tool_call_finished",
                    {
                        "outcome": "failed",
                        "result": {
                            "exitCode": 1,
                            "stderr": "private hunk did not match",
                        },
                    },
                    call=str(i),
                    tool="apply_patch",
                )
            )
        rows.append(
            event(
                5,
                "tool_call_finished",
                {
                    "outcome": "failed",
                    "result": {"stderr": "column private does not exist"},
                },
                call="z",
                tool="kubectl_admin",
            )
        )
        fixes = audit.summarize(rows)["fixes"]
        self.assertEqual(
            [(f["issue"], f["sessions"], f["repeat_calls"]) for f in fixes],
            [("patch_context", 1, 1), ("unknown_column", 0, 0)],
        )
        self.assertEqual(fixes[0]["next_tools"], {"apply_patch": 1})
        self.assertNotIn("private", json.dumps(fixes))

    def test_timestamp_boundary_and_limit(self):
        with (
            patch.object(audit, "PAGE", 3),
            patch.object(
                audit,
                "query",
                side_effect=[[(1, "1"), (2, "2"), (2, "3")], [(2, "2"), (2, "3")]],
            ),
        ):
            self.assertEqual(list(audit.frames(1, 4)), [1, 2, 3])
        with (
            patch.object(audit, "PAGE", 2),
            patch.object(audit, "query", return_value=[(1, "1"), (1, "2")]),
            self.assertRaisesRegex(RuntimeError, "partial"),
        ):
            list(audit.frames(1, 4))
