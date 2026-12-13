import io
import json
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest.mock import patch

import proxy


def make_vector(width, first=1):
    return [first] + [0] * (width - 1)


def make_upstream_response(payload, status=200):
    raw = json.dumps(payload).encode()
    response = io.BytesIO(raw)
    response.status = status
    response.headers = {"content-type": "application/json"}
    return response, raw


def mark_validated():
    with proxy.state_lock:
        proxy.validated_generation = proxy.readiness_generation


class ReadinessTest(unittest.TestCase):
    def setUp(self):
        proxy.invalidate_readiness()
        self.resident = False
        self.embeds = 0
        self.width = proxy.embedding_dimension
        self.first = 1
        self.respond = lambda: None
        self.addCleanup(proxy.invalidate_readiness)
        self.enterContext(patch.object(proxy, "require_gpu_residency", True))
        self.enterContext(patch.object(proxy, "upstream_request", self.upstream))

    def upstream(self, method, path, body=None, headers=None):
        if (method, path) == ("GET", "/api/ps"):
            models = (
                [{"name": proxy.embedding_model, "size_vram": 10}]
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
                return io.BytesIO(json.dumps({"models": [
                    {"name": proxy.embedding_model, "size_vram": 10}
                ]}).encode())
            inputs = json.loads(body)["input"]
            first = 0 if "import" in inputs else 1
            return io.BytesIO(json.dumps({"data": [
                {"embedding": make_vector(proxy.embedding_dimension, first)}
            ]}).encode())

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
            with ThreadingHTTPServer(("127.0.0.1", 0), proxy.Handler) as server:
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
        proxy.invalidate_readiness()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), proxy.Handler)
        self.worker = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05}
        )
        self.worker.start()
        self.addCleanup(self._stop_server)
        self.addCleanup(proxy.invalidate_readiness)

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

        for sample, status in (
            (valid_second, 200),
            (make_vector(proxy.embedding_dimension, 0), 502),
            (nan_second, 502),
            ([0, 1], 502),
        ):
            with self.subTest(status=status, width=len(sample)):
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
