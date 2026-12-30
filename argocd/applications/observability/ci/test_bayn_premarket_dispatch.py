"""Unit and local-HTTP failure/recovery tests for bayn_premarket_dispatch.py."""

from __future__ import annotations

import contextlib
import datetime as dt
import http.server
import io
import json
import pathlib
import sys
import threading
import unittest
from unittest import mock

CI_DIR = pathlib.Path(__file__).resolve().parent
if str(CI_DIR) not in sys.path:
    sys.path.insert(0, str(CI_DIR))

import bayn_premarket_dispatch as dispatch  # noqa: E402

try:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]
    ZoneInfoNotFoundError = Exception  # type: ignore[assignment]


def _make_run(
    run_id: int,
    created_at: str,
    *,
    status: str = "queued",
    conclusion: str | None = None,
    head_branch: str = "main",
    event: str = "workflow_dispatch",
    display_title: str = "BAYN premarket (preopen)",
) -> dict[str, object]:
    return {
        "id": run_id,
        "created_at": created_at,
        "status": status,
        "conclusion": conclusion,
        "head_branch": head_branch,
        "event": event,
        "display_title": display_title,
    }


def _utc(
    year: int, month: int, day: int, hour: int, minute: int, second: int = 0
) -> dt.datetime:
    return dt.datetime(year, month, day, hour, minute, second, tzinfo=dt.UTC)


class _FakeClock:
    def __init__(self, start: dt.datetime) -> None:
        self.current = start.astimezone(dt.UTC)
        self.sleeps: list[float] = []

    def now(self) -> dt.datetime:
        return self.current

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.current += dt.timedelta(seconds=seconds)


class _MockGitHubServer:
    def __init__(self, handler_factory) -> None:
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_factory)
        self.port = self.server.server_address[1]
        self.api_base = f"http://127.0.0.1:{self.port}/repos/proompteng/lab/actions/workflows/bayn-premarket.yml"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> _MockGitHubServer:
        self.thread.start()
        return self

    def __exit__(self, *args) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


class TimezoneAndWindowTest(unittest.TestCase):
    def test_us_eastern_fallback_matches_dst_transitions(self) -> None:
        fallback = dispatch._UsEasternTz()
        cases = [
            # (instant_utc, expected_local_parts, expected_tzname, expected_0845_utc_hour)
            # Winter EST (UTC-5): 08:45 ET == 13:45 UTC
            (_utc(2026, 12, 31, 13, 45), (2026, 12, 31, 8, 45), "EST", 13),
            # Day before spring forward (2026-03-08 is 2nd Sunday)
            (_utc(2026, 3, 7, 13, 45), (2026, 3, 7, 8, 45), "EST", 13),
            # Just before spring forward: 06:59 UTC == 01:59 EST, while 08:45 that day is EDT (12:45 UTC)
            (_utc(2026, 3, 8, 6, 59), (2026, 3, 8, 1, 59), "EST", 12),
            # Just after spring forward: 07:00 UTC == 03:00 EDT
            (_utc(2026, 3, 8, 7, 0), (2026, 3, 8, 3, 0), "EDT", 12),
            # Summer EDT (UTC-4): 08:45 ET == 12:45 UTC
            (_utc(2026, 7, 1, 12, 45), (2026, 7, 1, 8, 45), "EDT", 12),
            # Just before fall back (2026-11-01 is 1st Sunday): 05:59 UTC == 01:59 EDT, while 08:45 that day is EST (13:45 UTC)
            (_utc(2026, 11, 1, 5, 59), (2026, 11, 1, 1, 59), "EDT", 13),
            # Just after fall back: 06:00 UTC == 01:00 EST
            (_utc(2026, 11, 1, 6, 0), (2026, 11, 1, 1, 0), "EST", 13),
            # Monday after fall back: 08:45 ET == 13:45 UTC
            (_utc(2026, 11, 2, 13, 45), (2026, 11, 2, 8, 45), "EST", 13),
        ]
        for instant, expected_parts, expected_name, expected_slot_hour in cases:
            local = dispatch.to_ny(instant, fallback)
            self.assertEqual(
                (local.year, local.month, local.day, local.hour, local.minute),
                expected_parts,
            )
            self.assertEqual(local.tzname(), expected_name)
            self.assertEqual(
                dispatch.ny_slot_utc(local, 8, 45),
                _utc(
                    expected_parts[0],
                    expected_parts[1],
                    expected_parts[2],
                    expected_slot_hour,
                    45,
                ),
            )

        try:
            zi = ZoneInfo("America/New_York") if ZoneInfo is not None else None
        except ZoneInfoNotFoundError:
            zi = None
        if zi is not None:
            for instant, _, _, _ in cases:
                a = dispatch.to_ny(instant, fallback)
                b = dispatch.to_ny(instant, zi)
                self.assertEqual(a.replace(tzinfo=None), b.replace(tzinfo=None))
                self.assertEqual(a.utcoffset(), b.utcoffset())
                self.assertEqual(
                    dispatch.ny_slot_utc(a, 8, 45), dispatch.ny_slot_utc(b, 8, 45)
                )

    def test_ny_timezone_falls_back_when_tzdata_missing(self) -> None:
        with mock.patch.object(
            dispatch, "ZoneInfo", side_effect=ZoneInfoNotFoundError("no tzdata")
        ):
            tz = dispatch.ny_timezone()
        self.assertIsInstance(tz, dispatch._UsEasternTz)

    def test_window_guards_weekend_early_and_cutoff(self) -> None:
        fallback = dispatch._UsEasternTz()
        client = mock.Mock(spec=dispatch.GitHubDispatcher)

        # Saturday -> rejected without calling GitHub
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = dispatch.run_dispatch(
                client,
                now_fn=lambda: _utc(2026, 12, 26, 13, 45),
                tz=fallback,
            )
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(buf.getvalue())["reason"], "weekend")
        client.list_workflow_runs.assert_not_called()

        # 08:44:54 ET (too early, >5s skew) -> rejected
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = dispatch.run_dispatch(
                client,
                now_fn=lambda: _utc(2026, 12, 31, 13, 44, 54),
                tz=fallback,
            )
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(buf.getvalue())["reason"], "outside_preopen_window")

        # 09:15:00 ET (at cutoff) -> rejected
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = dispatch.run_dispatch(
                client,
                now_fn=lambda: _utc(2026, 12, 31, 14, 15, 0),
                tz=fallback,
            )
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(buf.getvalue())["reason"], "outside_preopen_window")
        client.dispatch_preopen.assert_not_called()

    def test_early_skew_waits_until_slot_then_dispatches(self) -> None:
        fallback = dispatch._UsEasternTz()
        clock = _FakeClock(_utc(2026, 12, 31, 13, 44, 58))
        client = mock.Mock(spec=dispatch.GitHubDispatcher)
        client.list_workflow_runs.side_effect = [
            [],
            [_make_run(101, "2026-12-31T13:45:00Z", status="queued")],
        ]
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = dispatch.run_dispatch(
                client, now_fn=clock.now, sleep_fn=clock.sleep, tz=fallback
            )
        self.assertEqual(code, 0)
        self.assertEqual(clock.sleeps, [2.0])
        client.dispatch_preopen.assert_called_once()
        event = json.loads(buf.getvalue())
        self.assertEqual(event["event"], "bayn_premarket_dispatched")
        self.assertEqual(event["run_id"], 101)

    def test_09_14_59_is_still_within_window(self) -> None:
        fallback = dispatch._UsEasternTz()
        clock = _FakeClock(_utc(2026, 12, 31, 14, 14, 59))
        client = mock.Mock(spec=dispatch.GitHubDispatcher)
        client.list_workflow_runs.side_effect = [
            [],
            [_make_run(202, "2026-12-31T14:14:59Z", status="queued")],
        ]
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = dispatch.run_dispatch(
                client, now_fn=clock.now, sleep_fn=clock.sleep, tz=fallback
            )
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(buf.getvalue())["run_id"], 202)

    def test_slow_lookup_crossing_cutoff_aborts_before_dispatch(self) -> None:
        fallback = dispatch._UsEasternTz()
        clock = _FakeClock(_utc(2026, 12, 31, 14, 14, 59))
        client = mock.Mock(spec=dispatch.GitHubDispatcher)

        def slow_list() -> list[dict[str, object]]:
            clock.current += dt.timedelta(seconds=2)
            return []

        client.list_workflow_runs.side_effect = slow_list
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = dispatch.run_dispatch(
                client, now_fn=clock.now, sleep_fn=clock.sleep, tz=fallback
            )
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(buf.getvalue())["reason"], "cutoff_reached")
        client.dispatch_preopen.assert_not_called()


class IdempotencyTest(unittest.TestCase):
    def test_find_existing_run_rules(self) -> None:
        slot = _utc(2026, 12, 31, 13, 45, 0)
        # Active preopen on main skips
        for status in ("queued", "in_progress", "waiting", "pending", "requested"):
            run = _make_run(1, "2026-12-31T13:45:02Z", status=status)
            self.assertIs(dispatch.find_existing_run([run], slot), run)

        # Successful preopen on main skips (including up to 60s before slot)
        success_run = _make_run(
            2, "2026-12-31T13:44:00Z", status="completed", conclusion="success"
        )
        self.assertIs(dispatch.find_existing_run([success_run], slot), success_run)

        # Earlier than slot - 60s ignored
        old_run = _make_run(
            3, "2026-12-31T13:43:59Z", status="completed", conclusion="success"
        )
        self.assertIsNone(dispatch.find_existing_run([old_run], slot))

        # Diagnostic or non-main or schedule runs do NOT block preopen dispatch
        for ignored in (
            _make_run(
                4,
                "2026-12-31T13:45:10Z",
                status="completed",
                conclusion="success",
                display_title="BAYN premarket (diagnostic)",
            ),
            _make_run(
                5,
                "2026-12-31T13:45:10Z",
                status="queued",
                head_branch="codex/feature",
            ),
            _make_run(
                6,
                "2026-12-31T13:45:10Z",
                status="completed",
                conclusion="success",
                event="schedule",
            ),
        ):
            self.assertIsNone(dispatch.find_existing_run([ignored], slot))

        # Prior failed/cancelled run allows a fresh recovery Job to dispatch
        failed = _make_run(
            7, "2026-12-31T13:45:05Z", status="completed", conclusion="failure"
        )
        cancelled = _make_run(
            8, "2026-12-31T13:45:05Z", status="completed", conclusion="cancelled"
        )
        self.assertIsNone(dispatch.find_existing_run([failed, cancelled], slot))

        # Same-Job retry after uncertain POST matches even a fast-failed run created >= attempt_started_at - 30s
        attempt_started = _utc(2026, 12, 31, 13, 46, 0)
        self.assertIs(
            dispatch.find_existing_run([failed], slot, attempt_started),
            None,
        )
        recent_failed = _make_run(
            9, "2026-12-31T13:45:35Z", status="completed", conclusion="failure"
        )
        self.assertIs(
            dispatch.find_existing_run([recent_failed], slot, attempt_started),
            recent_failed,
        )

    def test_main_requires_non_empty_token_before_network(self) -> None:
        buf = io.StringIO()
        with (
            mock.patch.dict("os.environ", {"GITHUB_TOKEN": "   "}, clear=False),
            mock.patch.object(dispatch, "GitHubDispatcher") as cls,
            contextlib.redirect_stdout(buf),
        ):
            code = dispatch.main()
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(buf.getvalue())["reason"], "missing_github_token")
        cls.assert_not_called()


class HttpFailureAndRecoveryTest(unittest.TestCase):
    def test_transient_503_retries_then_dispatches_and_confirms(self) -> None:
        state = {"posts": 0, "gets": 0, "runs": [], "headers": None, "body": None}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                state["gets"] += 1
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"workflow_runs": state["runs"]}).encode())

            def do_POST(self):
                state["posts"] += 1
                length = int(self.headers.get("Content-Length", "0"))
                state["body"] = json.loads(self.rfile.read(length))
                state["headers"] = dict(self.headers)
                if state["posts"] == 1:
                    self.send_response(503)
                    self.end_headers()
                    return
                state["runs"].append(
                    _make_run(777, "2026-12-31T13:45:05Z", status="queued")
                )
                self.send_response(204)
                self.end_headers()

        clock = _FakeClock(_utc(2026, 12, 31, 13, 45, 0))
        with _MockGitHubServer(Handler) as server:
            client = dispatch.GitHubDispatcher("secret-token-value", server.api_base)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                code = dispatch.run_dispatch(
                    client,
                    now_fn=clock.now,
                    sleep_fn=clock.sleep,
                    tz=dispatch._UsEasternTz(),
                )
        self.assertEqual(code, 0)
        self.assertEqual(state["posts"], 2)
        self.assertEqual(state["body"], {"ref": "main", "inputs": {"mode": "preopen"}})
        self.assertEqual(clock.sleeps, [5])
        output = buf.getvalue()
        self.assertNotIn("secret-token-value", output)
        self.assertEqual(json.loads(output)["run_id"], 777)

    def test_dropped_connection_after_post_accepted_is_idempotent(self) -> None:
        state = {"posts": 0, "runs": []}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"workflow_runs": state["runs"]}).encode())

            def do_POST(self):
                state["posts"] += 1
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                # Server accepted dispatch, then socket closed before HTTP 204
                state["runs"].append(
                    _make_run(
                        888,
                        "2026-12-31T13:45:01Z",
                        status="completed",
                        conclusion="failure",
                    )
                )
                self.connection.close()

        clock = _FakeClock(_utc(2026, 12, 31, 13, 45, 0))
        with _MockGitHubServer(Handler) as server:
            client = dispatch.GitHubDispatcher("secret-token-value", server.api_base)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                code = dispatch.run_dispatch(
                    client,
                    now_fn=clock.now,
                    sleep_fn=clock.sleep,
                    tz=dispatch._UsEasternTz(),
                )
        self.assertEqual(code, 0)
        self.assertEqual(state["posts"], 1)
        payload = json.loads(buf.getvalue())
        self.assertEqual(payload["event"], "bayn_premarket_dispatch_skipped")
        self.assertEqual(payload["run_id"], 888)

    def test_429_respects_bounded_retry_after_and_recovers(self) -> None:
        state = {"posts": 0, "runs": []}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"workflow_runs": state["runs"]}).encode())

            def do_POST(self):
                state["posts"] += 1
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                if state["posts"] == 1:
                    self.send_response(429)
                    self.send_header("Retry-After", "999")
                    self.end_headers()
                    return
                state["runs"].append(
                    _make_run(999, "2026-12-31T13:45:30Z", status="in_progress")
                )
                self.send_response(204)
                self.end_headers()

        clock = _FakeClock(_utc(2026, 12, 31, 13, 45, 0))
        with _MockGitHubServer(Handler) as server:
            client = dispatch.GitHubDispatcher("secret-token-value", server.api_base)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                code = dispatch.run_dispatch(
                    client,
                    now_fn=clock.now,
                    sleep_fn=clock.sleep,
                    tz=dispatch._UsEasternTz(),
                )
        self.assertEqual(code, 0)
        self.assertEqual(clock.sleeps, [30])
        self.assertEqual(json.loads(buf.getvalue())["run_id"], 999)

    def test_permanent_http_errors_and_redirects_fail_fast_without_leak(self) -> None:
        for status_code in (401, 403, 422, 302):
            state = {"posts": 0, "redirect_hit": False}

            class Handler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format, *args):
                    return

                def do_GET(self):
                    if self.path.startswith("/redirect-target"):
                        state["redirect_hit"] = True
                        self.send_response(200)
                        self.end_headers()
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"workflow_runs": []}).encode())

                def do_POST(self):
                    state["posts"] += 1
                    self.rfile.read(int(self.headers.get("Content-Length", "0")))
                    self.send_response(status_code)
                    if status_code == 302:
                        self.send_header("Location", "/redirect-target")
                    self.end_headers()
                    self.wfile.write(b"raw-error-body-secret-token-value")

            clock = _FakeClock(_utc(2026, 12, 31, 13, 45, 0))
            with _MockGitHubServer(Handler) as server:
                client = dispatch.GitHubDispatcher(
                    "secret-token-value", server.api_base
                )
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    code = dispatch.run_dispatch(
                        client,
                        now_fn=clock.now,
                        sleep_fn=clock.sleep,
                        tz=dispatch._UsEasternTz(),
                    )
            self.assertEqual(code, 1)
            self.assertEqual(state["posts"], 1)
            self.assertFalse(state["redirect_hit"])
            self.assertEqual(clock.sleeps, [])
            output = buf.getvalue()
            self.assertNotIn("secret-token-value", output)
            self.assertNotIn("raw-error-body", output)
            payload = json.loads(output)
            self.assertEqual(payload["reason"], "permanent_http_error")
            self.assertEqual(payload["status"], status_code)

    def test_204_without_immediate_run_indexing_still_succeeds(self) -> None:
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"workflow_runs": []}).encode())

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(204)
                self.end_headers()

        clock = _FakeClock(_utc(2026, 12, 31, 13, 45, 0))
        with _MockGitHubServer(Handler) as server:
            client = dispatch.GitHubDispatcher("secret-token-value", server.api_base)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                code = dispatch.run_dispatch(
                    client,
                    now_fn=clock.now,
                    sleep_fn=clock.sleep,
                    tz=dispatch._UsEasternTz(),
                )
        self.assertEqual(code, 0)
        payload = json.loads(buf.getvalue())
        self.assertTrue(payload["accepted"])
        self.assertIsNone(payload["run_id"])
        self.assertEqual(clock.sleeps, [3, 3, 3])


class ManifestContractTest(unittest.TestCase):
    def test_cronjob_manifest_matches_collector_image_and_hardening(self) -> None:
        cronjob = (CI_DIR / "bayn-premarket-dispatch.yaml").read_text(encoding="utf-8")
        collector = (CI_DIR / "collector.yaml").read_text(encoding="utf-8")
        kustomization = (CI_DIR / "kustomization.yaml").read_text(encoding="utf-8")

        self.assertIn('schedule: "45 8 * * 1-5"', cronjob)
        self.assertIn("timeZone: America/New_York", cronjob)
        self.assertIn("concurrencyPolicy: Forbid", cronjob)
        self.assertIn("startingDeadlineSeconds: 900", cronjob)
        self.assertIn("suspend: false", cronjob)
        self.assertIn("automountServiceAccountToken: false", cronjob)
        self.assertIn("runAsNonRoot: true", cronjob)
        self.assertIn("readOnlyRootFilesystem: true", cronjob)
        self.assertIn("allowPrivilegeEscalation: false", cronjob)
        self.assertIn("name: github-token", cronjob)
        self.assertIn("key: github_token", cronjob)
        self.assertIn("bayn-premarket-dispatch.yaml", kustomization)
        self.assertIn("name: bayn-premarket-dispatch", kustomization)

        expected_image = (
            "docker.io/library/python:3.14.7-alpine@"
            "sha256:c6ead215bfd31f1e433d968853b7a769989117115b728874824e6c0a27cb96fc"
        )
        self.assertIn(expected_image, collector)
        self.assertIn(expected_image, cronjob)


if __name__ == "__main__":
    unittest.main()
