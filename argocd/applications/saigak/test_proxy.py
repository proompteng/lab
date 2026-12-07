import io
import json
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest.mock import patch

import proxy


class ReadinessTest(unittest.TestCase):
    def setUp(self):
        proxy.validated.clear()
        self.resident = False
        self.embeds = 0
        self.width = proxy.embedding_dimension
        self.first = 1
        self.respond = lambda: None
        self.addCleanup(proxy.validated.clear)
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
                {"data": [{"embedding": [self.first] + [0] * (self.width - 1)}]}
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


class EmbeddingResponseTest(unittest.TestCase):
    def test_rejects_invalid_vectors_in_a_successful_batch(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), proxy.Handler) as server:
            worker = threading.Thread(target=server.serve_forever)
            worker.start()
            try:
                for sample, status in (
                    ([0, 1], 200),
                    ([0, 0], 502),
                    ([0, float("nan")], 502),
                ):
                    with self.subTest(status=status, sample=sample):
                        request = urllib.request.Request(
                            f"http://127.0.0.1:{server.server_port}/v1/embeddings",
                            data=b'{"model":"test","input":["first","second"]}',
                            headers={"Content-Type": "application/json"},
                        )
                        upstream_body = json.dumps(
                            {"data": [{"embedding": [1, 0]}, {"embedding": sample}]}
                        ).encode()
                        upstream = io.BytesIO(upstream_body)
                        upstream.status = 200
                        upstream.headers = {"content-type": "application/json"}
                        proxy.validated.set()
                        with patch.object(
                            proxy, "upstream_request", return_value=upstream
                        ):
                            try:
                                response = urllib.request.urlopen(request, timeout=3)
                            except urllib.error.HTTPError as error:
                                response = error
                            with response:
                                self.assertEqual(response.status, status)
                                if status == 200:
                                    self.assertEqual(response.read(), upstream_body)
                                else:
                                    self.assertFalse(proxy.validated.is_set())
            finally:
                proxy.validated.clear()
                server.shutdown()
                worker.join(3)
