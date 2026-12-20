import json
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from pathlib import Path
import tempfile
import threading
import unittest
from urllib import request, error
from unittest.mock import patch

from ledger import Ledger
from library import Handler, rpc
from operator_cli import project_history

PROJECT = "latency"
START = dict(
    project=PROJECT,
    run="one",
    actor="a",
    action="start",
    hypothesis="Queueing increases p95",
    change="batch reads",
    criteria="reduce p95 by 10%",
    limits="identical results",
    revision="a" * 40,
    dataset="load-v1",
    settings="8 threads",
    claim="measurement",
)


class TestLibrary(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "research.db"
        self.db = Ledger(self.path)
        self.add = self.db.contribute

    def finish(self, run, actor, outcome="pass"):
        self.add(
            dict(
                project=PROJECT,
                run=run,
                actor=actor,
                action="finish",
                result="12% lower p95",
                outcome=outcome,
                cost="3 CPU seconds",
                uncertainty="load sensitivity",
                next_step="test burst load",
                uri="s3://private/" + run,
                sha256=actor * 64,
            )
        )

    def replicate(self, run, actor, parent, outcome="pass"):
        self.add(
            dict(
                project=PROJECT, action="reproduce", run=run, actor=actor, parent=parent
            )
        )
        self.finish(run, actor, outcome)

    def review(self, candidate, replica, unseen=None):
        self.db.accept(
            PROJECT, candidate, replica, unseen, "s3://private/review", "f" * 64
        )

    def test_reproduction_and_holdout(self):
        self.add(START)
        self.finish("one", "a")
        with self.assertRaises(ValueError):
            self.review("one", "absent")
        with self.assertRaises(ValueError):
            self.replicate("two", "a", "one")
        self.replicate("two", "b", "one")
        self.review("one", "two")
        self.add(dict(START, run="three", claim="predictive", parent="one"))
        self.finish("three", "a")
        self.replicate("four", "b", "three")
        with self.assertRaisesRegex(ValueError, "unseen"):
            self.review("three", "four")
        check = dict(
            project=PROJECT, run="five", actor="c", action="unseen", parent="three"
        )
        with self.assertRaises(ValueError):
            self.add(dict(check, dataset="load-v1"))
        self.add(dict(check, dataset="future"))
        self.finish("five", "c", "fail")
        with self.assertRaises(ValueError):
            self.review("three", "four", "five")
        self.assertEqual(Ledger(self.path).history(PROJECT)["baseline"], "one")
        self.assertEqual(
            self.db.history(PROJECT, "five")["history"][0]["event"]["outcome"], "fail"
        )

    def test_predictive_pass(self):
        self.add(dict(START, claim="predictive"))
        self.finish("one", "a")
        self.replicate("two", "b", "one")
        self.add(
            dict(
                project=PROJECT,
                run="three",
                actor="c",
                action="unseen",
                parent="one",
                dataset="future",
            )
        )
        self.finish("three", "c")
        self.review("one", "two", "three")
        self.assertEqual(self.db.history(PROJECT)["baseline"], "one")

    def test_reject_cherry_picked_replication(self):
        self.add(START)
        self.finish("one", "a")
        self.replicate("two", "b", "one", "contradicted")
        self.replicate("three", "c", "one")
        with self.assertRaisesRegex(ValueError, "Conflicting"):
            self.review("one", "three")
        self.assertIsNone(self.db.history(PROJECT)["baseline"])

    def test_case_sensitive_dataset_and_settings(self):
        self.add(dict(START, dataset="s3://private/Training.csv"))
        self.add(dict(START, run="two", dataset="s3://private/training.csv"))
        self.add(
            dict(
                START,
                run="three",
                dataset="s3://private/training.csv",
                settings="8 THREADS",
            )
        )
        self.assertEqual(len(self.db.history(PROJECT)["history"]), 3)

    def test_duplicate_active_work(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(
                pool.map(lambda i: self.add(dict(START, run=f"run-{i}")), range(4))
            )
        self.assertEqual(sum("duplicate_of" in item for item in results), 3)
        self.assertEqual(len(self.db.history(PROJECT)["history"]), 1)

    def test_immutable_and_scoped(self):
        self.add(START)
        self.assertTrue(self.add(START)["duplicate"])
        for override in [
            dict(action="accept"),
            dict(action="exec"),
            dict(criteria="different"),
            dict(approved="yes"),
            dict(settings="api_key=private"),
        ]:
            with self.assertRaises(ValueError):
                self.add(dict(START, **override))
        self.assertFalse(self.db.history("unrelated")["history"])
        self.finish("one", "a")
        with self.assertRaises(ValueError):
            self.finish("one", "a", "fail")

    def test_restricted_legacy(self):
        item = dict(
            experiment_id="legacy",
            date="old",
            verdict="PROMOTED",
            hypothesis="sensitive",
            artifact_s3_uri="s3://bucket/captures/private",
        )
        record = next(project_history([item], [], {}))
        self.assertNotIn("sensitive", str(record))
        self.assertEqual(record["availability"], "sealed")
        self.assertEqual(record["artifacts"], [])

    @patch("library.subprocess.run")
    def test_fixed_argv(self, run):
        run.return_value.stdout = b"paper"
        for arg in ["--version", "; rm -rf /"]:
            reply = rpc(
                self.db,
                dict(
                    jsonrpc="2.0",
                    id=1,
                    method="tools/call",
                    params=dict(name="openresearch_search", arguments=dict(query=arg)),
                ),
            )
            self.assertEqual(reply["result"]["content"][0]["text"], "paper")
            self.assertEqual(run.call_args.args[0][-2:], ["--", arg])
            self.assertNotIn("KUBECONFIG", run.call_args.kwargs["env"])

    def test_wire(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.ledger = self.db
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/mcp"

        def post(method, params=None, **headers):
            req = request.Request(
                url,
                json.dumps(
                    dict(jsonrpc="2.0", method=method, id=1, params=params or {})
                ).encode(),
                headers={"Content-Type": "application/json", **headers},
            )
            with request.urlopen(req, timeout=3) as resp:
                return json.load(resp)["result"]

        self.assertEqual(len(post("tools/list")["tools"]), 4)
        self.assertTrue(post("tools/call", {"name": "launch_job"})["isError"])
        self.assertTrue(post("tools/call", {"name": "accept"})["isError"])
        post("tools/call", dict(name="research_contribute", arguments=START))
        self.assertIn(
            "Queueing",
            str(
                post(
                    "tools/call",
                    dict(name="research_history", arguments={"project": PROJECT}),
                )
            ),
        )
        with self.assertRaises(error.HTTPError) as caught:
            post("tools/list", Origin="https://other.invalid")
        self.assertEqual(caught.exception.code, 403)
