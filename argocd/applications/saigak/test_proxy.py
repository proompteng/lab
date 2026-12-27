import io
import json
import math
import socket
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

import proxy


def make_vector(width, first=1.0):
    return [first] + [0.0] * (width - 1)


def make_dense_unit_vector(width, seed=1):
    raw = [math.sin((idx + 1) * (seed + 0.37)) for idx in range(width)]
    norm = math.sqrt(math.fsum(val * val for val in raw))
    return [val / norm for val in raw]


def make_upstream_response(payload, status=200):
    raw = json.dumps(payload).encode()
    response = io.BytesIO(raw)
    response.status = status
    response.headers = {"content-type": "application/json"}
    return response, raw


def mark_validated(digest=None):
    with proxy.state_lock:
        proxy.validated_generation = proxy.readiness_generation
        proxy.current_model_digest = digest


class ReadinessTest(unittest.TestCase):
    def setUp(self):
        proxy.reset_runtime_state()
        self.resident = False
        self.embeds = 0
        self.width = proxy.embedding_dimension
        self.first = 1
        self.digest = "sha256-digest-v1"
        self.respond = lambda: None
        self.addCleanup(proxy.reset_runtime_state)
        self.enterContext(patch.object(proxy, "require_gpu_residency", True))
        self.enterContext(patch.object(proxy, "upstream_request", self.upstream))

    def upstream(self, method, path, body=None, headers=None):
        if (method, path) == ("GET", "/api/ps"):
            models = (
                [
                    {
                        "name": proxy.embedding_model,
                        "size_vram": 10,
                        "digest": self.digest,
                    }
                ]
                if self.resident
                else []
            )
            return io.BytesIO(json.dumps({"models": models}).encode())
        self.assertEqual((method, path), ("POST", "/v1/embeddings"))
        self.assertEqual(json.loads(body)["dimensions"], proxy.embedding_dimension)
        self.embeds += 1
        self.respond()
        self.resident = True
        return io.BytesIO(
            json.dumps(
                {"data": [{"embedding": make_vector(self.width, self.first)}]}
            ).encode()
        )

    def test_warms_once_and_recovers_when_ollama_restarts(self):
        self.assertTrue(proxy.ready()[0])
        self.assertTrue(proxy.ready()[0])
        self.assertEqual(self.embeds, 1)
        self.assertEqual(proxy.current_model_identity()[0], self.digest)
        self.resident = False
        self.assertTrue(proxy.ready()[0])
        self.assertEqual(self.embeds, 2)

    def test_overlapping_probes_do_not_enqueue_embeddings(self):
        entered, finish = threading.Event(), threading.Event()

        def wait_for_release():
            entered.set()
            finish.wait(5)

        self.respond = wait_for_release
        worker = threading.Thread(target=proxy.ready)
        worker.start()
        try:
            self.assertTrue(entered.wait(2))
            self.assertFalse(proxy.ready()[0])
            self.assertEqual(self.embeds, 1)
        finally:
            finish.set()
            worker.join(5)
        self.assertTrue(proxy.ready()[0])
        self.assertEqual(self.embeds, 1)

    def test_invalid_vector_cannot_mark_the_model_ready(self):
        self.width = 1
        self.assertFalse(proxy.ready()[0])
        self.width = proxy.embedding_dimension
        self.first = 0
        self.assertFalse(proxy.ready()[0])
        self.first = 1
        self.assertTrue(proxy.ready()[0])

    def test_input_specific_precision_failure_blocks_readiness(self):
        def upstream(method, path, body=None, headers=None):
            if (method, path) == ("GET", "/api/ps"):
                return io.BytesIO(
                    json.dumps(
                        {"models": [{"name": proxy.embedding_model, "size_vram": 10}]}
                    ).encode()
                )
            inputs = json.loads(body)["input"]
            first = 0 if "import" in inputs else 1
            return io.BytesIO(
                json.dumps(
                    {
                        "data": [
                            {"embedding": make_vector(proxy.embedding_dimension, first)}
                        ]
                    }
                ).encode()
            )

        with patch.object(proxy, "upstream_request", upstream):
            self.assertFalse(proxy.ready()[0])
            self.assertFalse(proxy.is_validated())

    def test_concurrent_invalid_response_during_warmup_residency_blocks_stale_ready(
        self,
    ):
        entered_ps = threading.Event()
        release_ps = threading.Event()
        warmup_result = []

        def upstream(method, path, body=None, headers=None):
            if (method, path) == ("GET", "/api/ps"):
                entered_ps.set()
                self.assertTrue(release_ps.wait(5))
                return io.BytesIO(
                    json.dumps(
                        {"models": [{"name": proxy.embedding_model, "size_vram": 10}]}
                    ).encode()
                )
            if json.loads(body).get("input") == ["client invalid"]:
                response, _ = make_upstream_response(
                    {"data": [{"embedding": make_vector(proxy.embedding_dimension, 0)}]}
                )
                return response
            self.embeds += 1
            self.resident = True
            return io.BytesIO(
                json.dumps(
                    {"data": [{"embedding": make_vector(proxy.embedding_dimension, 1)}]}
                ).encode()
            )

        with patch.object(proxy, "upstream_request", upstream):
            with proxy.SaigakHTTPServer(("127.0.0.1", 0), proxy.Handler) as server:
                http_worker = threading.Thread(
                    target=server.serve_forever, kwargs={"poll_interval": 0.05}
                )
                http_worker.start()
                warmup_worker = threading.Thread(
                    target=lambda: warmup_result.append(proxy.ready())
                )
                try:
                    warmup_worker.start()
                    self.assertTrue(entered_ps.wait(2))
                    request = urllib.request.Request(
                        f"http://127.0.0.1:{server.server_port}/v1/embeddings",
                        data=json.dumps(
                            {
                                "model": proxy.embedding_model,
                                "input": ["client invalid"],
                            }
                        ).encode(),
                        headers={"Content-Type": "application/json"},
                    )
                    with self.assertRaises(urllib.error.HTTPError) as raised:
                        urllib.request.urlopen(request, timeout=3)
                    self.assertEqual(raised.exception.code, 502)
                    raised.exception.close()
                finally:
                    release_ps.set()
                    warmup_worker.join(5)
                    server.shutdown()
                    http_worker.join(3)

        self.assertEqual(len(warmup_result), 1)
        self.assertFalse(warmup_result[0][0])
        self.assertFalse(proxy.is_validated())
        self.assertEqual(self.embeds, 1)
        self.assertTrue(proxy.ready()[0])
        self.assertEqual(self.embeds, 2)


class EmbeddingResponseTest(unittest.TestCase):
    def setUp(self):
        proxy.reset_runtime_state()
        self.server = proxy.SaigakHTTPServer(("127.0.0.1", 0), proxy.Handler)
        self.worker = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05}
        )
        self.worker.start()
        self.addCleanup(self._stop_server)
        self.addCleanup(proxy.reset_runtime_state)

    def _stop_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(3)

    def post_json(self, path, payload, upstream_payload):
        captured = []

        def fake_upstream(method, req_path, body=None, headers=None):
            captured.append(json.loads(body))
            response, _ = make_upstream_response(upstream_payload)
            return response

        request = urllib.request.Request(
            f"http://127.0.0.1:{self.server.server_port}{path}",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        mark_validated()
        with patch.object(proxy, "upstream_request", fake_upstream):
            try:
                response = urllib.request.urlopen(request, timeout=3)
            except urllib.error.HTTPError as error:
                response = error
            with response:
                return response.status, response.read(), captured

    def test_rejects_invalid_vectors_in_a_successful_batch(self):
        valid_second = make_vector(proxy.embedding_dimension, 0)
        valid_second[-1] = 1
        nan_second = make_vector(proxy.embedding_dimension, 0)
        nan_second[-1] = float("nan")

        # Test unsplit multi-vector batch validation directly.
        with patch.object(proxy, "max_upstream_batch_size", 4):
            for sample, status in (
                (valid_second, 200),
                (make_vector(proxy.embedding_dimension, 0), 502),
                (nan_second, 502),
                ([0, 1], 502),
            ):
                with self.subTest(mode="unsplit", status=status, width=len(sample)):
                    upstream_payload = {
                        "data": [
                            {"embedding": make_vector(proxy.embedding_dimension, 1)},
                            {"embedding": sample},
                        ]
                    }
                    got_status, body, _ = self.post_json(
                        "/v1/embeddings",
                        {"model": "test", "input": ["first", "second"]},
                        upstream_payload,
                    )
                    self.assertEqual(got_status, status)
                    if status == 200:
                        self.assertEqual(body, json.dumps(upstream_payload).encode())
                        self.assertTrue(proxy.is_validated())
                    else:
                        self.assertFalse(proxy.is_validated())

        # Test split-batch (max_upstream_batch_size=1) rejection aborts remaining items.
        for sample, status in (
            (valid_second, 200),
            (make_vector(proxy.embedding_dimension, 0), 502),
            (nan_second, 502),
            ([0, 1], 502),
        ):
            with self.subTest(mode="split", status=status, width=len(sample)):
                calls = []

                def fake_split_upstream(method, req_path, body=None, headers=None):
                    parsed = json.loads(body)
                    calls.append(parsed["input"])
                    vec = (
                        make_vector(proxy.embedding_dimension, 1)
                        if parsed["input"] == ["first"]
                        else sample
                    )
                    response, _ = make_upstream_response(
                        {
                            "object": "list",
                            "model": "test",
                            "data": [
                                {"object": "embedding", "index": 0, "embedding": vec}
                            ],
                            "usage": {"prompt_tokens": 3, "total_tokens": 3},
                        }
                    )
                    return response

                mark_validated()
                request = urllib.request.Request(
                    f"http://127.0.0.1:{self.server.server_port}/v1/embeddings",
                    data=json.dumps(
                        {"model": "test", "input": ["first", "second", "third"]}
                    ).encode(),
                    headers={"Content-Type": "application/json"},
                )
                with patch.object(proxy, "upstream_request", fake_split_upstream):
                    try:
                        response = urllib.request.urlopen(request, timeout=3)
                    except urllib.error.HTTPError as error:
                        response = error
                    with response:
                        got_status = response.status
                        body = response.read()
                self.assertEqual(got_status, status)
                if status == 200:
                    self.assertEqual(calls, [["first"], ["second"], ["third"]])
                    parsed = json.loads(body)
                    self.assertEqual(
                        [item["index"] for item in parsed["data"]], [0, 1, 2]
                    )
                    self.assertEqual(
                        parsed["usage"], {"prompt_tokens": 9, "total_tokens": 9}
                    )
                    self.assertTrue(proxy.is_validated())
                else:
                    # Third slice must not run after slice 2 fails validation.
                    self.assertEqual(calls, [["first"], ["second"]])
                    self.assertFalse(proxy.is_validated())

    def test_endpoint_dimension_and_shape_contracts(self):
        dim = proxy.embedding_dimension
        base = {"model": proxy.embedding_model, "input": "hello"}
        defaulted = {**base, "dimensions": dim}
        explicit_4096 = {**base, "dimensions": 4096}
        null_dim = {**base, "dimensions": None}
        legacy = {"model": proxy.embedding_model, "prompt": "hello"}

        cases = (
            (
                "openai_absent_2048_ok",
                "/v1/embeddings",
                base,
                {"data": [{"embedding": make_vector(dim)}]},
                200,
                defaulted,
            ),
            (
                "openai_absent_wrong_width",
                "/v1/embeddings",
                base,
                {"data": [{"embedding": make_vector(4096)}]},
                502,
                defaulted,
            ),
            (
                "openai_null_2048_ok",
                "/v1/embeddings",
                null_dim,
                {"data": [{"embedding": make_vector(dim)}]},
                200,
                defaulted,
            ),
            (
                "openai_null_wrong_width",
                "/v1/embeddings",
                null_dim,
                {"data": [{"embedding": make_vector(4096)}]},
                502,
                defaulted,
            ),
            (
                "openai_explicit_4096_ok",
                "/v1/embeddings",
                explicit_4096,
                {"data": [{"embedding": make_vector(4096)}]},
                200,
                explicit_4096,
            ),
            (
                "openai_explicit_4096_mismatch",
                "/v1/embeddings",
                explicit_4096,
                {"data": [{"embedding": make_vector(dim)}]},
                502,
                explicit_4096,
            ),
            (
                "openai_invalid_zero_dim",
                "/v1/embeddings",
                {**base, "dimensions": 0},
                {"data": [{"embedding": make_vector(dim)}]},
                400,
                None,
            ),
            (
                "openai_invalid_bool_dim",
                "/v1/embeddings",
                {**base, "dimensions": True},
                {"data": [{"embedding": make_vector(dim)}]},
                400,
                None,
            ),
            (
                "openai_wrong_shape",
                "/v1/embeddings",
                base,
                {"embeddings": [make_vector(dim)]},
                502,
                defaulted,
            ),
            (
                "ollama_embed_explicit_2048_ok",
                "/api/embed",
                defaulted,
                {"embeddings": [make_vector(dim)]},
                200,
                defaulted,
            ),
            (
                "ollama_embed_explicit_2048_mismatch",
                "/api/embed",
                defaulted,
                {"embeddings": [make_vector(4096)]},
                502,
                defaulted,
            ),
            (
                "ollama_embed_explicit_4096_ok",
                "/api/embed",
                explicit_4096,
                {"embeddings": [make_vector(4096)]},
                200,
                explicit_4096,
            ),
            (
                "ollama_embed_native_absent_ok",
                "/api/embed",
                base,
                {"embeddings": [make_vector(4096)]},
                200,
                base,
            ),
            (
                "ollama_embed_native_null_ok",
                "/api/embed",
                null_dim,
                {"embeddings": [make_vector(4096)]},
                200,
                null_dim,
            ),
            (
                "ollama_embed_wrong_shape",
                "/api/embed",
                base,
                {"data": [{"embedding": make_vector(4096)}]},
                502,
                base,
            ),
            (
                "ollama_legacy_native_ok",
                "/api/embeddings",
                legacy,
                {"embedding": make_vector(4096)},
                200,
                legacy,
            ),
            (
                "ollama_legacy_all_zero",
                "/api/embeddings",
                legacy,
                {"embedding": make_vector(4096, 0)},
                502,
                legacy,
            ),
        )

        for (
            name,
            path,
            req_payload,
            upstream_payload,
            status,
            expected_forwarded,
        ) in cases:
            with self.subTest(case=name):
                got_status, body, captured = self.post_json(
                    path, req_payload, upstream_payload
                )
                self.assertEqual(got_status, status)
                if expected_forwarded is None:
                    self.assertEqual(captured, [])
                else:
                    self.assertEqual(captured, [expected_forwarded])
                if status == 200:
                    self.assertEqual(body, json.dumps(upstream_payload).encode())
                    self.assertTrue(proxy.is_validated())
                elif status == 400:
                    self.assertTrue(proxy.is_validated())
                else:
                    self.assertFalse(proxy.is_validated())


class DualPortSchedulingAndReuseTest(unittest.TestCase):
    def setUp(self):
        proxy.reset_runtime_state()
        self.bg_server = proxy.SaigakHTTPServer(
            ("127.0.0.1", 0), proxy.BackgroundHandler
        )
        self.int_server = proxy.SaigakHTTPServer(
            ("127.0.0.1", 0), proxy.InteractiveHandler
        )
        self.threads = []
        for srv in (self.bg_server, self.int_server):
            t = threading.Thread(
                target=srv.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
            )
            t.start()
            self.threads.append(t)
        self.addCleanup(self._stop)
        self.addCleanup(proxy.reset_runtime_state)

    def _stop(self):
        for srv in (self.bg_server, self.int_server):
            srv.shutdown()
            srv.server_close()
        for t in self.threads:
            t.join(3)

    def _request(self, server, path, payload=None, headers=None, timeout=5):
        data = None if payload is None else json.dumps(payload).encode()
        req_headers = (
            {"Content-Type": "application/json"} if payload is not None else {}
        )
        if headers:
            req_headers.update(headers)
        req = urllib.request.Request(
            f"http://127.0.0.1:{server.server_port}{path}",
            data=data,
            headers=req_headers,
            method="POST" if payload is not None else "GET",
        )
        try:
            resp = urllib.request.urlopen(req, timeout=timeout)
        except urllib.error.HTTPError as err:
            resp = err
        with resp:
            return resp.status, dict(resp.headers.items()), resp.read()

    def test_trustworthy_classification_and_shape_demotion(self):
        mark_validated(digest="digest-a")

        def fake_upstream(method, path, body=None, headers=None):
            parsed = json.loads(body)
            dim = parsed.get("dimensions", 2048)
            response, _ = make_upstream_response(
                {
                    "object": "list",
                    "model": parsed["model"],
                    "data": [
                        {
                            "object": "embedding",
                            "index": 0,
                            "embedding": make_vector(dim),
                        }
                    ],
                    "usage": {"prompt_tokens": 2, "total_tokens": 2},
                }
            )
            return response

        with patch.object(proxy, "upstream_request", fake_upstream):
            # Spoofing interactive header on background port 11434 stays background.
            status, headers, _ = self._request(
                self.bg_server,
                "/v1/embeddings",
                {"model": proxy.embedding_model, "input": "spoof", "dimensions": 1024},
                headers={"X-Saigak-Traffic-Class": "interactive"},
            )
            self.assertEqual(status, 200)
            self.assertEqual(headers.get("x-saigak-class"), "background")

            # Interactive port defaults to interactive.
            status, headers, _ = self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": "real query",
                    "dimensions": 4096,
                },
            )
            self.assertEqual(status, 200)
            self.assertEqual(headers.get("x-saigak-class"), "interactive")

            # Trusted interactive caller may downgrade voluntarily to background.
            status, headers, _ = self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": "note save",
                    "dimensions": 4096,
                },
                headers={"X-Saigak-Traffic-Class": "background"},
            )
            self.assertEqual(status, 200)
            self.assertEqual(headers.get("x-saigak-class"), "background")

            # Oversized interactive batch is automatically demoted to background.
            with patch.object(proxy, "interactive_max_inputs", 2):
                status, headers, _ = self._request(
                    self.int_server,
                    "/v1/embeddings",
                    {
                        "model": proxy.embedding_model,
                        "input": ["a", "b", "c"],
                        "dimensions": 1024,
                    },
                )
                self.assertEqual(status, 200)
                self.assertEqual(headers.get("x-saigak-class"), "background")
                self.assertEqual(proxy.metrics.snapshot()["demotions_total"], 1)

    def test_interactive_preempts_queued_background_and_splits_batches(self):
        mark_validated(digest="digest-a")
        first_started = threading.Event()
        release_first = threading.Event()
        order = []
        order_lock = threading.Lock()
        active_upstream = 0
        max_concurrent_upstream = 0

        def fake_upstream(method, path, body=None, headers=None):
            nonlocal active_upstream, max_concurrent_upstream
            parsed = json.loads(body)
            inp = parsed["input"]
            label = inp[0] if isinstance(inp, list) else inp
            with order_lock:
                active_upstream += 1
                max_concurrent_upstream = max(max_concurrent_upstream, active_upstream)
                order.append(label)
            try:
                if label == "bg-batch-0":
                    first_started.set()
                    self.assertTrue(release_first.wait(5))
                else:
                    time.sleep(0.02)
                dim = parsed["dimensions"]
                response, _ = make_upstream_response(
                    {
                        "object": "list",
                        "model": parsed["model"],
                        "data": [
                            {
                                "object": "embedding",
                                "index": 0,
                                "embedding": make_vector(dim),
                            }
                        ],
                        "usage": {"prompt_tokens": 5, "total_tokens": 5},
                    }
                )
                return response
            finally:
                with order_lock:
                    active_upstream -= 1

        results = {}

        def run_req(name, server, payload):
            results[name] = self._request(server, "/v1/embeddings", payload, timeout=10)

        with patch.object(proxy, "upstream_request", fake_upstream):
            bg_batch = threading.Thread(
                target=run_req,
                args=(
                    "bg_batch",
                    self.bg_server,
                    {
                        "model": proxy.embedding_model,
                        "input": [
                            "bg-batch-0",
                            "bg-batch-1",
                            "bg-batch-2",
                            "bg-batch-3",
                        ],
                        "dimensions": 1024,
                    },
                ),
            )
            bg_batch.start()
            self.assertTrue(first_started.wait(2))

            # Enqueue extra background requests while bg-batch-0 holds the single GPU slot.
            bg_extra = []
            for idx in range(3):
                t = threading.Thread(
                    target=run_req,
                    args=(
                        f"bg_{idx}",
                        self.bg_server,
                        {
                            "model": proxy.embedding_model,
                            "input": f"bg-extra-{idx}",
                            "dimensions": 1024,
                        },
                    ),
                )
                t.start()
                bg_extra.append(t)

            # Wait until background requests are queued.
            deadline = time.monotonic() + 2
            while (
                proxy.scheduler.snapshot()["queue_depth"]["background"] < 3
                and time.monotonic() < deadline
            ):
                time.sleep(0.01)

            # Now submit an interactive query and release the single in-flight background item.
            t_int_start = time.monotonic()
            int_thread = threading.Thread(
                target=run_req,
                args=(
                    "interactive",
                    self.int_server,
                    {
                        "model": proxy.embedding_model,
                        "input": "interactive-query",
                        "dimensions": 4096,
                    },
                ),
            )
            int_thread.start()
            while (
                proxy.scheduler.snapshot()["queue_depth"]["interactive"] < 1
                and time.monotonic() < deadline
            ):
                time.sleep(0.01)

            release_first.set()
            int_thread.join(5)
            int_elapsed = time.monotonic() - t_int_start
            bg_batch.join(5)
            for t in bg_extra:
                t.join(5)

        self.assertEqual(max_concurrent_upstream, 1)
        # Interactive query runs immediately after the single in-flight bg-batch-0, ahead of all remaining bg work.
        self.assertEqual(order[0], "bg-batch-0")
        self.assertEqual(order[1], "interactive-query")
        self.assertLess(int_elapsed, 0.5)
        self.assertEqual(results["interactive"][0], 200)
        self.assertEqual(results["bg_batch"][0], 200)
        bg_body = json.loads(results["bg_batch"][2])
        self.assertEqual(len(bg_body["data"]), 4)
        self.assertEqual([item["index"] for item in bg_body["data"]], [0, 1, 2, 3])
        self.assertEqual(bg_body["usage"], {"prompt_tokens": 20, "total_tokens": 20})

    def test_fairness_prevents_indefinite_background_starvation(self):
        mark_validated(digest="digest-a")
        first_started = threading.Event()
        release_first = threading.Event()
        order = []
        lock = threading.Lock()

        def fake_upstream(method, path, body=None, headers=None):
            parsed = json.loads(body)
            label = parsed["input"]
            with lock:
                order.append(label)
            if label == "blocker":
                first_started.set()
                self.assertTrue(release_first.wait(5))
            else:
                time.sleep(0.01)
            response, _ = make_upstream_response(
                {
                    "object": "list",
                    "model": parsed["model"],
                    "data": [
                        {
                            "object": "embedding",
                            "index": 0,
                            "embedding": make_vector(parsed["dimensions"]),
                        }
                    ],
                }
            )
            return response

        with (
            patch.object(proxy, "upstream_request", fake_upstream),
            patch.object(proxy, "interactive_burst_limit", 2),
        ):
            threads = []
            blocker = threading.Thread(
                target=self._request,
                args=(
                    self.bg_server,
                    "/v1/embeddings",
                    {
                        "model": proxy.embedding_model,
                        "input": "blocker",
                        "dimensions": 1024,
                    },
                ),
            )
            blocker.start()
            self.assertTrue(first_started.wait(2))

            for idx in range(2):
                t = threading.Thread(
                    target=self._request,
                    args=(
                        self.bg_server,
                        "/v1/embeddings",
                        {
                            "model": proxy.embedding_model,
                            "input": f"bg-{idx}",
                            "dimensions": 1024,
                        },
                    ),
                )
                t.start()
                threads.append(t)

            for idx in range(5):
                t = threading.Thread(
                    target=self._request,
                    args=(
                        self.int_server,
                        "/v1/embeddings",
                        {
                            "model": proxy.embedding_model,
                            "input": f"int-{idx}",
                            "dimensions": 4096,
                        },
                    ),
                )
                t.start()
                threads.append(t)

            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                snap = proxy.scheduler.snapshot()["queue_depth"]
                if snap["background"] >= 2 and snap["interactive"] >= 5:
                    break
                time.sleep(0.01)

            release_first.set()
            blocker.join(5)
            for t in threads:
                t.join(5)

        self.assertEqual(order[0], "blocker")
        # After blocker, burst limit = 2 serves 2 interactive then 1 background, 2 interactive then 1 background, 1 interactive.
        classes = ["int" if name.startswith("int-") else "bg" for name in order[1:]]
        self.assertEqual(classes, ["int", "int", "bg", "int", "int", "bg", "int"])

    def test_overload_deadline_and_client_disconnect_cancellation(self):
        mark_validated(digest="digest-a")
        blocker_started = threading.Event()
        release_blocker = threading.Event()
        seen_inputs = []
        seen_lock = threading.Lock()

        def fake_upstream(method, path, body=None, headers=None):
            parsed = json.loads(body)
            with seen_lock:
                seen_inputs.append(parsed["input"])
            if parsed["input"] == "hold-slot":
                blocker_started.set()
                self.assertTrue(release_blocker.wait(5))
            response, _ = make_upstream_response(
                {
                    "object": "list",
                    "model": parsed["model"],
                    "data": [
                        {
                            "object": "embedding",
                            "index": 0,
                            "embedding": make_vector(parsed["dimensions"]),
                        }
                    ],
                }
            )
            return response

        with (
            patch.object(proxy, "upstream_request", fake_upstream),
            patch.object(proxy, "max_background_queue", 2),
        ):
            holder = threading.Thread(
                target=self._request,
                args=(
                    self.bg_server,
                    "/v1/embeddings",
                    {
                        "model": proxy.embedding_model,
                        "input": "hold-slot",
                        "dimensions": 1024,
                    },
                ),
            )
            holder.start()
            self.assertTrue(blocker_started.wait(2))

            # 1) Queue one request that will exceed its short caller deadline -> 504, never reaches upstream.
            expired_result = []
            expired_thread = threading.Thread(
                target=lambda: expired_result.append(
                    self._request(
                        self.bg_server,
                        "/v1/embeddings",
                        {
                            "model": proxy.embedding_model,
                            "input": "will-timeout",
                            "dimensions": 1024,
                        },
                        headers={"X-Saigak-Deadline-Ms": "120"},
                    )
                )
            )
            expired_thread.start()

            # 2) Queue one raw TCP request and abruptly close the client socket -> cancelled before dispatch.
            raw_body = json.dumps(
                {
                    "model": proxy.embedding_model,
                    "input": "will-disconnect",
                    "dimensions": 1024,
                }
            ).encode()
            raw_sock = socket.create_connection(
                ("127.0.0.1", self.bg_server.server_port), timeout=2
            )
            raw_sock.sendall(
                b"POST /v1/embeddings HTTP/1.0\r\n"
                b"Host: 127.0.0.1\r\n"
                b"Content-Type: application/json\r\n"
                + f"Content-Length: {len(raw_body)}\r\n\r\n".encode()
                + raw_body
            )

            deadline = time.monotonic() + 2
            while (
                proxy.scheduler.snapshot()["queue_depth"]["background"] < 2
                and time.monotonic() < deadline
            ):
                time.sleep(0.01)

            # 3) Third queued background request overflows max_background_queue=2 -> fast 503 + Retry-After.
            ov_status, ov_headers, _ = self._request(
                self.bg_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": "overflow",
                    "dimensions": 1024,
                },
            )
            self.assertEqual(ov_status, 503)
            self.assertEqual(ov_headers.get("retry-after"), "1")

            # Disconnect raw client and wait for timeout request to finish BEFORE releasing slot.
            raw_sock.close()
            expired_thread.join(3)
            self.assertEqual(expired_result[0][0], 504)
            # Wait briefly for disconnect pruning loop to remove the disconnected ticket.
            prune_deadline = time.monotonic() + 1.5
            while (
                proxy.scheduler.snapshot()["queue_depth"]["background"] > 0
                and time.monotonic() < prune_deadline
            ):
                time.sleep(0.02)

            release_blocker.set()
            holder.join(3)

        self.assertEqual(seen_inputs, ["hold-slot"])
        self.assertTrue(proxy.is_validated())

    def test_reuse_4096_to_1024_projection_coalescing_isolation_and_invalidation(self):
        mark_validated(digest="digest-v1")
        v4096 = make_dense_unit_vector(4096, seed=7)
        expected_1024 = proxy.project_and_normalize(v4096, 1024)
        expected_2048 = proxy.project_and_normalize(v4096, 2048)
        self.assertIsNotNone(expected_1024)
        self.assertIsNotNone(expected_2048)
        calls = []
        calls_lock = threading.Lock()
        first_entered = threading.Event()
        release_first = threading.Event()
        block_query = "coalesced hybrid query"

        def fake_upstream(method, path, body=None, headers=None):
            if (method, path) == ("GET", "/api/ps"):
                return io.BytesIO(
                    json.dumps(
                        {
                            "models": [
                                {
                                    "name": proxy.embedding_model,
                                    "size_vram": 10,
                                    "digest": current_ps_digest[0],
                                }
                            ]
                        }
                    ).encode()
                )
            parsed = json.loads(body)
            dim = parsed["dimensions"]
            inp = parsed["input"]
            text = inp[0] if isinstance(inp, list) else inp
            with calls_lock:
                calls.append((text, dim))
            if text == block_query and dim == 4096:
                first_entered.set()
                self.assertTrue(release_first.wait(5))
            vec = (
                v4096
                if dim == 4096
                else (expected_1024 if dim == 1024 else expected_2048)
            )
            response, _ = make_upstream_response(
                {
                    "object": "list",
                    "model": proxy.embedding_model,
                    "data": [{"object": "embedding", "index": 0, "embedding": vec}],
                    "usage": {"prompt_tokens": 9, "total_tokens": 9},
                }
            )
            return response

        current_ps_digest = ["digest-v1"]
        with patch.object(proxy, "upstream_request", fake_upstream):
            # 1) Sequential Agents 4096-d (string) -> Hindsight 1024-d (list + encoding_format=float) -> 1 upstream call!
            st1, h1, b1 = self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": "sequential hybrid query",
                    "dimensions": 4096,
                },
            )
            st2, h2, b2 = self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": ["sequential hybrid query"],
                    "dimensions": 1024,
                    "encoding_format": "float",
                },
            )
            self.assertEqual(st1, 200)
            self.assertEqual(st2, 200)
            self.assertEqual(h1.get("x-saigak-cache"), "miss")
            self.assertEqual(h2.get("x-saigak-cache"), "projected")
            self.assertEqual(len(calls), 1)
            got_1024 = json.loads(b2)["data"][0]["embedding"]
            self.assertEqual(len(got_1024), 1024)
            self.assertLess(
                max(abs(a - b) for a, b in zip(got_1024, expected_1024)), 1e-12
            )
            self.assertEqual(
                json.loads(b2)["usage"], {"prompt_tokens": 9, "total_tokens": 9}
            )

            # 2) Background listener CANNOT read the interactive cache (isolation).
            st_bg, h_bg, _ = self._request(
                self.bg_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": ["sequential hybrid query"],
                    "dimensions": 1024,
                    "encoding_format": "float",
                },
            )
            self.assertEqual(st_bg, 200)
            self.assertEqual(h_bg.get("x-saigak-cache"), "miss")
            self.assertEqual(len(calls), 2)

            # 3) Different user scope, approximate whitespace, or unknown options NEVER reuse.
            for payload in (
                {
                    "model": proxy.embedding_model,
                    "input": "sequential hybrid query",
                    "dimensions": 1024,
                    "user": "tenant-b",
                },
                {
                    "model": proxy.embedding_model,
                    "input": "sequential hybrid query ",
                    "dimensions": 1024,
                },
                {
                    "model": proxy.embedding_model,
                    "input": "sequential hybrid query",
                    "dimensions": 1024,
                    "encoding_format": "base64",
                },
                {
                    "model": proxy.embedding_model,
                    "input": "sequential hybrid query",
                    "dimensions": 1024,
                    "truncate": False,
                },
            ):
                st, h, _ = self._request(self.int_server, "/v1/embeddings", payload)
                self.assertEqual(st, 200)
                self.assertEqual(h.get("x-saigak-cache"), "miss")
            self.assertEqual(len(calls), 6)

            # 4) 1024-d cached entry NEVER satisfies a 4096-d request.
            self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": "narrow first",
                    "dimensions": 1024,
                },
            )
            st_wide, h_wide, _ = self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": "narrow first",
                    "dimensions": 4096,
                },
            )
            self.assertEqual(st_wide, 200)
            self.assertEqual(h_wide.get("x-saigak-cache"), "miss")
            self.assertEqual(len(calls), 8)

            # 5) Concurrent in-flight coalescing: 4096-d leader + concurrent 1024-d waiter -> 1 upstream call!
            waiter_out = []
            leader = threading.Thread(
                target=lambda: self._request(
                    self.int_server,
                    "/v1/embeddings",
                    {
                        "model": proxy.embedding_model,
                        "input": block_query,
                        "dimensions": 4096,
                    },
                )
            )
            leader.start()
            self.assertTrue(first_entered.wait(2))
            waiter = threading.Thread(
                target=lambda: waiter_out.append(
                    self._request(
                        self.int_server,
                        "/v1/embeddings",
                        {
                            "model": proxy.embedding_model,
                            "input": [block_query],
                            "dimensions": 1024,
                            "encoding_format": "float",
                        },
                    )
                )
            )
            waiter.start()
            time.sleep(0.05)
            release_first.set()
            leader.join(5)
            waiter.join(5)
            self.assertEqual(waiter_out[0][0], 200)
            self.assertEqual(
                waiter_out[0][1].get("x-saigak-cache"), "coalesced_projected"
            )
            self.assertEqual(len(calls), 9)

            # 6) Model digest change invalidates cache immediately.
            current_ps_digest[0] = "digest-v2"
            self.assertTrue(proxy.resident())
            st_after_digest, h_after_digest, _ = self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": ["sequential hybrid query"],
                    "dimensions": 1024,
                },
            )
            self.assertEqual(st_after_digest, 200)
            self.assertEqual(h_after_digest.get("x-saigak-cache"), "miss")
            self.assertEqual(len(calls), 10)

            # 7) Metrics and stats expose per-class telemetry and NEVER leak query content.
            m_status, _, m_body = self._request(self.bg_server, "/metrics")
            s_status, _, s_body = self._request(self.bg_server, "/stats")
            self.assertEqual(m_status, 200)
            self.assertEqual(s_status, 200)
            metrics_text = m_body.decode()
            stats_json = s_body.decode()
            self.assertIn(
                'saigak_embedding_cache_hits_total{kind="projected"} 1', metrics_text
            )
            self.assertIn(
                'saigak_embedding_cache_hits_total{kind="coalesced_projected"} 1',
                metrics_text,
            )
            self.assertIn("saigak_embedding_queue_wait_seconds_count", metrics_text)
            self.assertIn(
                "saigak_embedding_service_duration_seconds_count", metrics_text
            )
            self.assertNotIn("sequential hybrid query", metrics_text)
            self.assertNotIn("sequential hybrid query", stats_json)
            self.assertNotIn(block_query, metrics_text)
            self.assertNotIn(block_query, stats_json)

    def test_zero_prefix_norm_does_not_project_and_cache_respects_lru_and_ttl(self):
        mark_validated(digest="digest-v1")
        # Vector whose first 1024 elements are all zero, but tail is non-zero (valid 4096-d, invalid 1024-d prefix).
        tail_only = [0.0] * 1024 + [1.0] + [0.0] * (4096 - 1025)
        self.assertIsNone(proxy.project_and_normalize(tail_only, 1024))

        calls = []

        def fake_upstream(method, path, body=None, headers=None):
            parsed = json.loads(body)
            dim = parsed["dimensions"]
            calls.append((parsed["input"], dim))
            vec = tail_only if dim == 4096 else make_vector(dim, 1.0)
            response, _ = make_upstream_response(
                {
                    "object": "list",
                    "model": proxy.embedding_model,
                    "data": [{"object": "embedding", "index": 0, "embedding": vec}],
                }
            )
            return response

        with (
            patch.object(proxy, "upstream_request", fake_upstream),
            patch.object(proxy, "query_cache_max_entries", 2),
            patch.object(proxy, "query_cache_ttl_seconds", 0.15),
        ):
            self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": "zero-prefix",
                    "dimensions": 4096,
                },
            )
            # Zero prefix cannot project -> safely falls back to upstream.
            st, h, _ = self._request(
                self.int_server,
                "/v1/embeddings",
                {
                    "model": proxy.embedding_model,
                    "input": "zero-prefix",
                    "dimensions": 1024,
                },
            )
            self.assertEqual(st, 200)
            self.assertEqual(h.get("x-saigak-cache"), "miss")
            self.assertEqual(len(calls), 2)

            # LRU eviction bound: 3 distinct keys with max_entries=2 evicts oldest.
            for key in ("k1", "k2", "k3"):
                self._request(
                    self.int_server,
                    "/v1/embeddings",
                    {"model": proxy.embedding_model, "input": key, "dimensions": 4096},
                )
            self.assertEqual(proxy.query_cache.snapshot()["entries"], 2)

            # TTL expiry evicts remaining entries.
            time.sleep(0.2)
            st_exp, h_exp, _ = self._request(
                self.int_server,
                "/v1/embeddings",
                {"model": proxy.embedding_model, "input": "k3", "dimensions": 4096},
            )
            self.assertEqual(st_exp, 200)
            self.assertEqual(h_exp.get("x-saigak-cache"), "miss")

    def test_ollama_embed_batch_split_and_boundary_errors(self):
        mark_validated(digest="digest-v1")
        calls = []

        def fake_upstream(method, path, body=None, headers=None):
            parsed = json.loads(body)
            calls.append((path, parsed["input"]))
            response, _ = make_upstream_response(
                {
                    "model": parsed["model"],
                    "embeddings": [make_vector(1024, float(len(calls)))],
                    "total_duration": 10,
                    "load_duration": 2,
                    "prompt_eval_count": 4,
                }
            )
            return response

        with patch.object(proxy, "upstream_request", fake_upstream):
            st, _, raw = self._request(
                self.bg_server,
                "/api/embed",
                {
                    "model": proxy.embedding_model,
                    "input": ["first", "second"],
                    "dimensions": 1024,
                },
            )
            self.assertEqual(st, 200)
            self.assertEqual(
                calls,
                [("/api/embed", ["first"]), ("/api/embed", ["second"])],
            )
            parsed = json.loads(raw)
            self.assertEqual(len(parsed["embeddings"]), 2)
            self.assertEqual(parsed["total_duration"], 20)
            self.assertEqual(parsed["load_duration"], 4)
            self.assertEqual(parsed["prompt_eval_count"], 8)

            # Blocked completion path returns 400, unsupported path returns 404.
            st_block, _, _ = self._request(self.bg_server, "/api/chat", {"model": "x"})
            self.assertEqual(st_block, 400)
            st_404, _, _ = self._request(self.bg_server, "/unknown")
            self.assertEqual(st_404, 404)

            # Batch exceeding max_batch_inputs returns 400 without calling upstream.
            with patch.object(proxy, "max_batch_inputs", 2):
                st_big, _, _ = self._request(
                    self.bg_server,
                    "/v1/embeddings",
                    {
                        "model": proxy.embedding_model,
                        "input": ["a", "b", "c"],
                        "dimensions": 1024,
                    },
                )
                self.assertEqual(st_big, 400)

            # Request exceeding max_request_bytes returns 413 without calling upstream.
            with patch.object(proxy, "max_request_bytes", 64):
                st_413, _, _ = self._request(
                    self.bg_server,
                    "/v1/embeddings",
                    {
                        "model": proxy.embedding_model,
                        "input": "x" * 100,
                        "dimensions": 1024,
                    },
                )
                self.assertEqual(st_413, 413)

            self.assertEqual(len(calls), 2)
            self.assertTrue(proxy.is_validated())
