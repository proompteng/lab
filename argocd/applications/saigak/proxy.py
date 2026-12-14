import json
import math
import os
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

upstream = os.environ.get("SAIGAK_UPSTREAM_URL", "http://127.0.0.1:11435").rstrip("/")
embedding_model = os.environ.get("SAIGAK_EMBEDDING_MODEL", "qwen3-embedding-saigak:8b")
embedding_dimension = int(os.environ.get("SAIGAK_EMBEDDING_DIMENSION", "2048"))
timeout_seconds = float(os.environ.get("SAIGAK_PROXY_TIMEOUT_SECONDS", "60"))
require_gpu_residency = (
    os.environ.get("SAIGAK_REQUIRE_GPU_RESIDENCY", "false").lower() == "true"
)

blocked_prefixes = (
    "/api/chat",
    "/api/generate",
    "/v1/chat/completions",
    "/v1/completions",
)

allowed_prefixes = (
    "/api/embed",
    "/api/embeddings",
    "/api/ps",
    "/api/tags",
    "/api/version",
    "/v1/embeddings",
    "/v1/models",
)
embedding_paths = ("/api/embed", "/api/embeddings", "/v1/embeddings")


def upstream_request(method, path, body=None, headers=None):
    request = urllib.request.Request(
        f"{upstream}{path}",
        data=body,
        method=method,
        headers=headers or {},
    )
    return urllib.request.urlopen(request, timeout=timeout_seconds)


def positive_dimension(value):
    return value if type(value) is int and value > 0 else None


def prepare_embedding_request(path, body):
    if path == "/v1/embeddings":
        try:
            payload = json.loads(body or b"")
        except (ValueError, UnicodeDecodeError):
            return None, None, "expected a JSON object"
        if not isinstance(payload, dict):
            return None, None, "expected a JSON object"
        dimensions = payload.get("dimensions")
        if dimensions is None:
            expected_dimension = embedding_dimension
            payload["dimensions"] = expected_dimension
        else:
            expected_dimension = positive_dimension(dimensions)
            if expected_dimension is None:
                return None, None, "dimensions must be a positive integer"
        return json.dumps(payload).encode(), expected_dimension, None

    if path == "/api/embed":
        try:
            payload = json.loads(body or b"")
        except (ValueError, UnicodeDecodeError):
            return body, None, None
        if isinstance(payload, dict):
            return body, positive_dimension(payload.get("dimensions")), None
    return body, None, None


def decode_vectors(payload, path):
    if path == "/v1/embeddings":
        data = payload.get("data")
        if not isinstance(data, list):
            return None
        return [
            item.get("embedding") if isinstance(item, dict) else None for item in data
        ]
    if path == "/api/embeddings":
        return [payload["embedding"]] if "embedding" in payload else None
    if path == "/api/embed":
        vectors = payload.get("embeddings")
        if isinstance(vectors, list) and vectors and not isinstance(vectors[0], list):
            return [vectors]
        return vectors
    return None


def valid_embeddings(body, path, dimension=None):
    try:
        payload = json.loads(body)
    except ValueError:
        return False
    if not isinstance(payload, dict):
        return False

    vectors = decode_vectors(payload, path)
    return (
        isinstance(vectors, list)
        and bool(vectors)
        and all(
            isinstance(vector, list)
            and (dimension is None or len(vector) == dimension)
            and all(
                type(value) in (int, float) and math.isfinite(value) for value in vector
            )
            and any(vector)
            for vector in vectors
        )
    )


def model_is_resident(payload):
    models = payload.get("models")
    if not isinstance(models, list):
        return False
    for model in models:
        if not isinstance(model, dict):
            continue
        if (
            model.get("name") != embedding_model
            and model.get("model") != embedding_model
        ):
            continue
        if not require_gpu_residency:
            return True
        size_vram = model.get("size_vram", 0)
        try:
            return int(size_vram) > 0
        except (TypeError, ValueError):
            return False
    return False


warmup_lock = threading.Lock()
state_lock = threading.Lock()
readiness_generation = 0
validated_generation = None


def is_validated():
    with state_lock:
        return validated_generation == readiness_generation


def invalidate_readiness():
    global readiness_generation, validated_generation
    with state_lock:
        readiness_generation += 1
        validated_generation = None


def resident():
    with upstream_request("GET", "/api/ps") as response:
        return model_is_resident(json.load(response))


def cached_ready():
    with state_lock:
        if validated_generation != readiness_generation:
            return False
        generation = readiness_generation
    if not resident():
        return False
    with state_lock:
        return validated_generation == generation and readiness_generation == generation


def ready():
    global readiness_generation, validated_generation
    try:
        if cached_ready():
            return True, "ok"
        # Only a cold or restarted runner needs an inference. Busy probes must
        # not enqueue behind user embeddings while Kubernetes removes the endpoint.
        if not warmup_lock.acquire(blocking=False):
            return False, "model warming"
        try:
            if cached_ready():
                return True, "ok"
            with state_lock:
                readiness_generation += 1
                validated_generation = None
                generation = readiness_generation
            body = json.dumps(
                {
                    "model": embedding_model,
                    # This token reproduces Qwen3 FP16 overflow while a greeting
                    # can return a healthy vector from the same loaded runner.
                    "input": ["import"],
                    "dimensions": embedding_dimension,
                }
            ).encode()
            with upstream_request(
                "POST", "/v1/embeddings", body, {"content-type": "application/json"}
            ) as response:
                if not valid_embeddings(
                    response.read(), "/v1/embeddings", embedding_dimension
                ):
                    return False, "invalid embedding from Ollama"
            if not resident():
                return False, "embedding model is not resident"
            with state_lock:
                if readiness_generation != generation:
                    return False, "readiness invalidated during warmup"
                validated_generation = generation
            return True, "ok"
        finally:
            warmup_lock.release()
    except Exception as error:
        return False, str(error)


class Handler(BaseHTTPRequestHandler):
    server_version = "saigak-embedding-proxy/1"

    def write_json(self, status, payload):
        raw = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/livez":
            self.write_json(200, {"status": "ok"})
            return
        if self.path == "/readyz":
            ok, reason = ready()
            self.write_json(
                200 if ok else 503,
                {"status": "ok" if ok else "error", "reason": reason},
            )
            return
        self.proxy()

    def do_POST(self):
        self.proxy()

    def proxy(self):
        path = self.path
        if path.startswith(blocked_prefixes):
            self.write_json(
                400,
                {
                    "error": {
                        "message": "Saigak is embeddings-only; use Flamingo for completions.",
                        "type": "invalid_request_error",
                        "code": "completion_disabled",
                    },
                },
            )
            return
        if not path.startswith(allowed_prefixes):
            self.write_json(
                404, {"error": {"message": "unsupported Saigak embeddings endpoint"}}
            )
            return

        length = int(self.headers.get("content-length", "0"))
        body = self.rfile.read(length) if length > 0 else None
        request_path = path.partition("?")[0]
        is_embedding_post = self.command == "POST" and request_path in embedding_paths
        expected_dimension = None
        if is_embedding_post:
            body, expected_dimension, error_message = prepare_embedding_request(
                request_path, body
            )
            if error_message is not None:
                self.write_json(400, {"error": {"message": error_message}})
                return
        headers = {
            key: value
            for key, value in self.headers.items()
            if key.lower() in {"authorization", "content-type", "accept"}
        }
        try:
            with upstream_request(self.command, path, body, headers) as response:
                status = response.status
                response_headers = list(response.headers.items())
                raw = response.read()
            if is_embedding_post and not valid_embeddings(
                raw, request_path, expected_dimension
            ):
                invalidate_readiness()
                self.write_json(
                    502, {"error": {"message": "invalid embedding from Ollama"}}
                )
                return
            self.send_response(status)
            for key, value in response_headers:
                if key.lower() not in {
                    "transfer-encoding",
                    "connection",
                    "content-length",
                }:
                    self.send_header(key, value)
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except urllib.error.HTTPError as error:
            with error:
                raw = error.read()
                content_type = (
                    error.headers.get("content-type") if error.headers else None
                ) or "application/json"
            self.send_response(error.code)
            self.send_header("content-type", content_type)
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except Exception as error:
            self.write_json(
                502, {"error": {"message": str(error), "code": "upstream_unavailable"}}
            )

    def log_message(self, fmt, *args):
        print("[saigak-proxy]", fmt % args, flush=True)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 11434), Handler).serve_forever()
