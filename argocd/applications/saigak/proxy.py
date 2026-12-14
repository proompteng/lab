import collections
import hashlib
import json
import math
import os
import select
import socket
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

upstream = os.environ.get("SAIGAK_UPSTREAM_URL", "http://127.0.0.1:11435").rstrip("/")
embedding_model = os.environ.get("SAIGAK_EMBEDDING_MODEL", "qwen3-embedding-saigak:8b")
embedding_dimension = int(os.environ.get("SAIGAK_EMBEDDING_DIMENSION", "2048"))
timeout_seconds = float(os.environ.get("SAIGAK_PROXY_TIMEOUT_SECONDS", "60"))
require_gpu_residency = (
    os.environ.get("SAIGAK_REQUIRE_GPU_RESIDENCY", "false").lower() == "true"
)
listen_port = int(os.environ.get("SAIGAK_LISTEN_PORT", "11434"))
interactive_listen_port = int(os.environ.get("SAIGAK_INTERACTIVE_LISTEN_PORT", "11436"))
max_interactive_queue = max(
    1, int(os.environ.get("SAIGAK_MAX_INTERACTIVE_QUEUE", "64"))
)
max_background_queue = max(1, int(os.environ.get("SAIGAK_MAX_BACKGROUND_QUEUE", "64")))
interactive_queue_timeout_seconds = max(
    0.1, float(os.environ.get("SAIGAK_INTERACTIVE_QUEUE_TIMEOUT_SECONDS", "10"))
)
background_queue_timeout_seconds = max(
    0.1, float(os.environ.get("SAIGAK_BACKGROUND_QUEUE_TIMEOUT_SECONDS", "45"))
)
interactive_burst_limit = max(
    1, int(os.environ.get("SAIGAK_INTERACTIVE_BURST_LIMIT", "4"))
)
max_upstream_batch_size = max(
    1, int(os.environ.get("SAIGAK_MAX_UPSTREAM_BATCH_SIZE", "1"))
)
max_batch_inputs = max(1, int(os.environ.get("SAIGAK_MAX_BATCH_INPUTS", "128")))
max_request_bytes = max(
    1024, int(os.environ.get("SAIGAK_MAX_REQUEST_BYTES", str(4 * 1024 * 1024)))
)
interactive_max_inputs = max(
    1, int(os.environ.get("SAIGAK_INTERACTIVE_MAX_INPUTS", "4"))
)
interactive_max_chars = max(
    256, int(os.environ.get("SAIGAK_INTERACTIVE_MAX_CHARS", "16384"))
)
query_cache_ttl_seconds = max(
    0.0, float(os.environ.get("SAIGAK_QUERY_CACHE_TTL_SECONDS", "15"))
)
query_cache_max_entries = max(
    0, int(os.environ.get("SAIGAK_QUERY_CACHE_MAX_ENTRIES", "256"))
)
projection_source_dimension = int(
    os.environ.get("SAIGAK_PROJECTION_SOURCE_DIMENSION", "4096")
)
projection_target_dimensions = frozenset(
    int(part.strip())
    for part in os.environ.get(
        "SAIGAK_PROJECTION_TARGET_DIMENSIONS", "1024,2048"
    ).split(",")
    if part.strip()
)
projection_allowed_models = frozenset(
    part.strip()
    for part in os.environ.get("SAIGAK_PROJECTION_MODELS", embedding_model).split(",")
    if part.strip()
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
reusable_request_keys = frozenset(
    {"model", "input", "dimensions", "encoding_format", "user"}
)
histogram_buckets = (0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0)
_request_timeout = threading.local()


def upstream_request(method, path, body=None, headers=None):
    effective_timeout = getattr(_request_timeout, "value", None)
    if effective_timeout is None:
        effective_timeout = timeout_seconds
    request = urllib.request.Request(
        f"{upstream}{path}",
        data=body,
        method=method,
        headers=headers or {},
    )
    return urllib.request.urlopen(request, timeout=effective_timeout)


def positive_dimension(value):
    return value if type(value) is int and value > 0 else None


def valid_vector(vector, dimension=None):
    return (
        isinstance(vector, list)
        and bool(vector)
        and (dimension is None or len(vector) == dimension)
        and all(
            type(value) in (int, float) and math.isfinite(value) for value in vector
        )
        and any(vector)
    )


def project_and_normalize(vector, target_dimension):
    if (
        not isinstance(vector, list)
        or type(target_dimension) is not int
        or target_dimension <= 0
        or len(vector) < target_dimension
    ):
        return None
    prefix = vector[:target_dimension]
    if not all(
        type(value) in (int, float) and math.isfinite(value) for value in prefix
    ):
        return None
    norm_sq = math.fsum(float(value) * float(value) for value in prefix)
    if not math.isfinite(norm_sq) or norm_sq <= 1e-24:
        return None
    norm = math.sqrt(norm_sq)
    projected = [float(value) / norm for value in prefix]
    return projected if valid_vector(projected, target_dimension) else None


def build_openai_embedding_response(model_name, vector, usage=None):
    payload = {
        "object": "list",
        "data": [{"object": "embedding", "index": 0, "embedding": vector}],
        "model": model_name,
    }
    if isinstance(usage, dict):
        payload["usage"] = usage
    return json.dumps(payload).encode()


@dataclass
class PreparedEmbeddingRequest:
    request_path: str
    body: bytes
    payload: dict | None
    expected_dimension: int | None
    string_inputs: list[str] | None
    input_count: int
    total_chars: int


def _inspect_inputs(payload, request_path):
    if request_path == "/api/embeddings":
        prompt = payload.get("prompt")
        return None, 1, len(prompt) if isinstance(prompt, str) else 0
    raw_input = payload.get("input")
    if isinstance(raw_input, str):
        return [raw_input], 1, len(raw_input)
    if isinstance(raw_input, list):
        if raw_input and all(isinstance(item, str) for item in raw_input):
            return raw_input, len(raw_input), sum(len(item) for item in raw_input)
        return None, max(1, len(raw_input)), 0
    return None, 1, 0


def parse_embedding_request(path, body):
    raw_body = body or b""
    if path == "/v1/embeddings":
        try:
            payload = json.loads(raw_body)
        except (ValueError, UnicodeDecodeError):
            return None, "expected a JSON object"
        if not isinstance(payload, dict):
            return None, "expected a JSON object"
        dimensions = payload.get("dimensions")
        if dimensions is None:
            expected_dimension = embedding_dimension
            payload["dimensions"] = expected_dimension
        else:
            expected_dimension = positive_dimension(dimensions)
            if expected_dimension is None:
                return None, "dimensions must be a positive integer"
        string_inputs, input_count, total_chars = _inspect_inputs(payload, path)
        if string_inputs is not None and len(string_inputs) > max_batch_inputs:
            return None, f"batch input count exceeds limit ({max_batch_inputs})"
        return (
            PreparedEmbeddingRequest(
                path,
                json.dumps(payload).encode(),
                payload,
                expected_dimension,
                string_inputs,
                input_count,
                total_chars,
            ),
            None,
        )

    if path == "/api/embed":
        try:
            payload = json.loads(raw_body)
        except (ValueError, UnicodeDecodeError):
            payload = None
        if isinstance(payload, dict):
            string_inputs, input_count, total_chars = _inspect_inputs(payload, path)
            if string_inputs is not None and len(string_inputs) > max_batch_inputs:
                return None, f"batch input count exceeds limit ({max_batch_inputs})"
            return (
                PreparedEmbeddingRequest(
                    path,
                    raw_body,
                    payload,
                    positive_dimension(payload.get("dimensions")),
                    string_inputs,
                    input_count,
                    total_chars,
                ),
                None,
            )
    return PreparedEmbeddingRequest(
        path, raw_body, None, None, None, 1, len(raw_body)
    ), None


def prepare_embedding_request(path, body):
    prepared, error_message = parse_embedding_request(path, body)
    if error_message is not None:
        return None, None, error_message
    return prepared.body, prepared.expected_dimension, None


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


def valid_embeddings(body, path, dimension=None, expected_count=None):
    try:
        payload = json.loads(body)
    except ValueError:
        return False
    if not isinstance(payload, dict):
        return False
    vectors = decode_vectors(payload, path)
    if not isinstance(vectors, list) or not vectors:
        return False
    if expected_count is not None and len(vectors) != expected_count:
        return False
    return all(valid_vector(vector, dimension) for vector in vectors)


def find_resident_model(payload):
    models = payload.get("models")
    if not isinstance(models, list):
        return None
    for model in models:
        if not isinstance(model, dict):
            continue
        if (
            model.get("name") != embedding_model
            and model.get("model") != embedding_model
        ):
            continue
        if not require_gpu_residency:
            return model
        try:
            return model if int(model.get("size_vram", 0)) > 0 else None
        except (TypeError, ValueError):
            return None
    return None


def model_is_resident(payload):
    return find_resident_model(payload) is not None


class _Histogram:
    def __init__(self):
        self.counts = [0] * (len(histogram_buckets) + 1)
        self.sum = 0.0
        self.count = 0

    def observe(self, value):
        clamped = max(0.0, float(value))
        self.sum += clamped
        self.count += 1
        for idx, bound in enumerate(histogram_buckets):
            if clamped <= bound:
                self.counts[idx] += 1
        self.counts[-1] += 1

    def snapshot(self):
        return {
            "count": self.count,
            "sum": round(self.sum, 6),
            "avg_ms": round((self.sum / self.count) * 1000.0, 3) if self.count else 0.0,
        }


class MetricsRegistry:
    def __init__(self):
        self._lock = threading.Lock()
        self.reset()

    def reset(self):
        with self._lock:
            self.requests = collections.Counter()
            self.inputs = collections.Counter()
            self.upstream_calls = collections.Counter()
            self.cache_hits = collections.Counter()
            self.cache_evictions = 0
            self.cache_invalidations = 0
            self.demotions = 0
            self.queue_wait = {"interactive": _Histogram(), "background": _Histogram()}
            self.service_duration = {
                "interactive": _Histogram(),
                "background": _Histogram(),
            }
            self.total_duration = {
                "interactive": _Histogram(),
                "background": _Histogram(),
            }

    def record_request(
        self,
        traffic_class,
        outcome,
        *,
        inputs=0,
        upstream_calls=0,
        queue_wait_s=None,
        service_s=None,
        total_s=None,
    ):
        with self._lock:
            self.requests[(traffic_class, outcome)] += 1
            if inputs > 0:
                self.inputs[traffic_class] += inputs
            if upstream_calls > 0:
                self.upstream_calls[traffic_class] += upstream_calls
            if queue_wait_s is not None and traffic_class in self.queue_wait:
                self.queue_wait[traffic_class].observe(queue_wait_s)
            if service_s is not None and traffic_class in self.service_duration:
                self.service_duration[traffic_class].observe(service_s)
            if total_s is not None and traffic_class in self.total_duration:
                self.total_duration[traffic_class].observe(total_s)

    def record_cache_hit(self, kind):
        with self._lock:
            self.cache_hits[kind] += 1

    def record_cache_eviction(self, count=1):
        with self._lock:
            self.cache_evictions += count

    def record_cache_invalidation(self):
        with self._lock:
            self.cache_invalidations += 1

    def record_demotion(self):
        with self._lock:
            self.demotions += 1

    def snapshot(self):
        q = scheduler.snapshot()
        c = query_cache.snapshot()
        with self._lock:
            classes = {
                cls: {
                    "outcomes": {
                        out: cnt
                        for (c_name, out), cnt in sorted(self.requests.items())
                        if c_name == cls
                    },
                    "inputs_total": self.inputs[cls],
                    "upstream_calls_total": self.upstream_calls[cls],
                    "queue_depth": q["queue_depth"][cls],
                    "in_flight": q["in_flight"][cls],
                    "queue_wait": self.queue_wait[cls].snapshot(),
                    "service_duration": self.service_duration[cls].snapshot(),
                    "total_duration": self.total_duration[cls].snapshot(),
                }
                for cls in ("interactive", "background")
            }
            return {
                "classes": classes,
                "demotions_total": self.demotions,
                "cache": {
                    "entries": c["entries"],
                    "in_flight": c["in_flight"],
                    "hits": dict(sorted(self.cache_hits.items())),
                    "evictions_total": self.cache_evictions,
                    "invalidations_total": self.cache_invalidations,
                },
                "readiness": {
                    "validated": is_validated(),
                    "generation": readiness_generation,
                    "model_digest_present": current_model_digest is not None,
                },
            }

    def prometheus_text(self):
        q = scheduler.snapshot()
        c = query_cache.snapshot()
        lines = []
        with self._lock:
            lines.append("# TYPE saigak_embedding_requests_total counter")
            for (cls, outcome), count in sorted(self.requests.items()):
                lines.append(
                    f'saigak_embedding_requests_total{{class="{cls}",outcome="{outcome}"}} {count}'
                )
            for name, kind, values in (
                ("saigak_embedding_inputs_total", "counter", self.inputs),
                (
                    "saigak_embedding_upstream_calls_total",
                    "counter",
                    self.upstream_calls,
                ),
                ("saigak_embedding_queue_depth", "gauge", q["queue_depth"]),
                ("saigak_embedding_in_flight", "gauge", q["in_flight"]),
            ):
                lines.append(f"# TYPE {name} {kind}")
                for cls in ("interactive", "background"):
                    lines.append(f'{name}{{class="{cls}"}} {values[cls]}')
            lines.extend(
                [
                    "# TYPE saigak_embedding_demotions_total counter",
                    f"saigak_embedding_demotions_total {self.demotions}",
                    "# TYPE saigak_embedding_cache_entries gauge",
                    f"saigak_embedding_cache_entries {c['entries']}",
                    "# TYPE saigak_embedding_cache_hits_total counter",
                    *[
                        f'saigak_embedding_cache_hits_total{{kind="{kind}"}} {count}'
                        for kind, count in sorted(self.cache_hits.items())
                    ],
                    "# TYPE saigak_embedding_cache_evictions_total counter",
                    f"saigak_embedding_cache_evictions_total {self.cache_evictions}",
                    "# TYPE saigak_embedding_cache_invalidations_total counter",
                    f"saigak_embedding_cache_invalidations_total {self.cache_invalidations}",
                ]
            )
            for name, histograms in (
                ("saigak_embedding_queue_wait_seconds", self.queue_wait),
                ("saigak_embedding_service_duration_seconds", self.service_duration),
                ("saigak_embedding_total_duration_seconds", self.total_duration),
            ):
                lines.append(f"# TYPE {name} histogram")
                for cls in ("interactive", "background"):
                    hist = histograms[cls]
                    for idx, bound in enumerate(histogram_buckets):
                        lines.append(
                            f'{name}_bucket{{class="{cls}",le="{bound}"}} {hist.counts[idx]}'
                        )
                    lines.append(
                        f'{name}_bucket{{class="{cls}",le="+Inf"}} {hist.counts[-1]}'
                    )
                    lines.append(f'{name}_sum{{class="{cls}"}} {hist.sum:.6f}')
                    lines.append(f'{name}_count{{class="{cls}"}} {hist.count}')
        return "\n".join(lines) + "\n"


@dataclass
class _Ticket:
    traffic_class: str
    enqueued_at: float
    deadline: float
    is_disconnected: object
    granted: bool = False
    cancelled: bool = False
    cancel_reason: str | None = None


class EmbeddingScheduler:
    def __init__(self):
        self._cond = threading.Condition(threading.Lock())
        self._warmup = collections.deque()
        self._interactive = collections.deque()
        self._background = collections.deque()
        self._active = None
        self._consecutive_interactive = 0

    def reset(self):
        with self._cond:
            for queue in (self._warmup, self._interactive, self._background):
                while queue:
                    ticket = queue.popleft()
                    ticket.cancelled = True
                    ticket.cancel_reason = "reset"
            self._active = None
            self._consecutive_interactive = 0
            self._cond.notify_all()

    def snapshot(self):
        with self._cond:
            active_class = self._active.traffic_class if self._active else None
            return {
                "queue_depth": {
                    "interactive": len(self._interactive),
                    "background": len(self._background),
                    "warmup": len(self._warmup),
                },
                "in_flight": {
                    "interactive": 1 if active_class == "interactive" else 0,
                    "background": 1 if active_class == "background" else 0,
                    "warmup": 1 if active_class == "warmup" else 0,
                },
            }

    def _prune_queue_locked(self, queue, now):
        kept = collections.deque()
        pruned = False
        while queue:
            ticket = queue.popleft()
            if ticket.cancelled:
                pruned = True
            elif ticket.deadline <= now:
                ticket.cancelled = True
                ticket.cancel_reason = "timeout"
                pruned = True
            elif ticket.is_disconnected():
                ticket.cancelled = True
                ticket.cancel_reason = "disconnected"
                pruned = True
            else:
                kept.append(ticket)
        queue.extend(kept)
        if pruned:
            self._cond.notify_all()

    def _prune_stale_locked(self):
        now = time.monotonic()
        for queue in (self._warmup, self._interactive, self._background):
            self._prune_queue_locked(queue, now)

    def _dispatch_locked(self):
        if self._active is not None:
            return
        self._prune_stale_locked()
        next_ticket = None
        if self._warmup:
            next_ticket = self._warmup.popleft()
        elif self._interactive and self._background:
            if self._consecutive_interactive < interactive_burst_limit:
                next_ticket = self._interactive.popleft()
                self._consecutive_interactive += 1
            else:
                next_ticket = self._background.popleft()
                self._consecutive_interactive = 0
        elif self._interactive:
            next_ticket = self._interactive.popleft()
            self._consecutive_interactive = 0
        elif self._background:
            next_ticket = self._background.popleft()
            self._consecutive_interactive = 0
        if next_ticket is not None:
            next_ticket.granted = True
            self._active = next_ticket
            self._cond.notify_all()

    def _remove_locked(self, ticket, reason):
        if ticket.granted:
            return
        for queue in (self._warmup, self._interactive, self._background):
            try:
                queue.remove(ticket)
                break
            except ValueError:
                continue
        ticket.cancelled = True
        ticket.cancel_reason = reason

    def acquire(self, traffic_class, deadline, is_disconnected=lambda: False):
        ticket = _Ticket(traffic_class, time.monotonic(), deadline, is_disconnected)
        with self._cond:
            self._prune_stale_locked()
            if traffic_class == "interactive":
                if len(self._interactive) >= max_interactive_queue:
                    return None, "overloaded", 0.0
                self._interactive.append(ticket)
            elif traffic_class == "background":
                if len(self._background) >= max_background_queue:
                    return None, "overloaded", 0.0
                self._background.append(ticket)
            else:
                self._warmup.append(ticket)

            self._dispatch_locked()
            while not ticket.granted and not ticket.cancelled:
                remaining = ticket.deadline - time.monotonic()
                if remaining <= 0:
                    self._remove_locked(ticket, "timeout")
                    break
                if is_disconnected():
                    self._remove_locked(ticket, "disconnected")
                    break
                self._cond.wait(timeout=min(remaining, 0.05))
                if not ticket.granted and not ticket.cancelled:
                    self._dispatch_locked()

            wait_s = max(0.0, time.monotonic() - ticket.enqueued_at)
            return (
                (ticket, None, wait_s)
                if ticket.granted
                else (None, ticket.cancel_reason or "timeout", wait_s)
            )

    def release(self, ticket):
        if ticket is None:
            return
        with self._cond:
            if self._active is ticket:
                self._active = None
                self._dispatch_locked()


@dataclass
class _ReuseRequest:
    base_key: tuple
    model: str
    digest: str
    generation: int
    user_scope: str
    text: str
    expected_dimension: int


@dataclass
class _CacheEntry:
    text: str
    vector: list
    dimension: int
    model: str
    usage: dict | None
    expires_at: float


@dataclass
class _InFlightSlot:
    base_key: tuple
    text: str
    dimension: int
    generation: int
    event: threading.Event = field(default_factory=threading.Event)
    entry: _CacheEntry | None = None
    failure_kind: str | None = None


def can_project_dimension(model_name, source_dimension, target_dimension):
    return (
        model_name in projection_allowed_models
        and source_dimension == projection_source_dimension
        and target_dimension in projection_target_dimensions
        and target_dimension < source_dimension
    )


class QueryReuseCache:
    def __init__(self):
        self._lock = threading.Lock()
        self._entries = collections.OrderedDict()
        self._in_flight = collections.defaultdict(list)

    def clear(self, *, count_invalidation=False):
        with self._lock:
            had_entries = bool(self._entries)
            self._entries.clear()
            for slots in self._in_flight.values():
                for slot in slots:
                    if not slot.event.is_set():
                        slot.failure_kind = "invalidated"
                        slot.event.set()
            self._in_flight.clear()
        if count_invalidation and had_entries:
            metrics.record_cache_invalidation()

    def snapshot(self):
        with self._lock:
            return {
                "entries": len(self._entries),
                "in_flight": sum(len(slots) for slots in self._in_flight.values()),
            }

    def _evict_expired_locked(self, now):
        expired = [k for k, entry in self._entries.items() if entry.expires_at <= now]
        for key in expired:
            self._entries.pop(key, None)
        if expired:
            metrics.record_cache_eviction(len(expired))

    def _materialize_response(self, req, entry, *, coalesced=False):
        if entry.text != req.text:
            return None, None
        if entry.dimension == req.expected_dimension:
            if not valid_vector(entry.vector, req.expected_dimension):
                return None, None
            kind = "coalesced_exact" if coalesced else "exact"
            return kind, build_openai_embedding_response(
                entry.model, entry.vector, entry.usage
            )
        if can_project_dimension(req.model, entry.dimension, req.expected_dimension):
            projected = project_and_normalize(entry.vector, req.expected_dimension)
            if projected is None:
                return None, None
            kind = "coalesced_projected" if coalesced else "projected"
            return kind, build_openai_embedding_response(
                entry.model, projected, entry.usage
            )
        return None, None

    def lookup_or_register_in_flight(self, req):
        if query_cache_ttl_seconds <= 0 or query_cache_max_entries <= 0:
            return None, None, None, False
        now = time.monotonic()
        with self._lock:
            self._evict_expired_locked(now)
            entry = self._entries.get(req.base_key)
            if entry is not None:
                kind, raw = self._materialize_response(req, entry, coalesced=False)
                if raw is not None:
                    self._entries.move_to_end(req.base_key)
                    return kind, raw, None, False
            for slot in self._in_flight.get(req.base_key, ()):
                if slot.text != req.text or slot.generation != req.generation:
                    continue
                if slot.dimension == req.expected_dimension or can_project_dimension(
                    req.model, slot.dimension, req.expected_dimension
                ):
                    return None, None, slot, False
            leader = _InFlightSlot(
                req.base_key, req.text, req.expected_dimension, req.generation
            )
            self._in_flight[req.base_key].append(leader)
            return None, None, leader, True

    def finish_in_flight(self, req, leader, *, entry=None, failure_kind=None):
        now = time.monotonic()
        with self._lock:
            slots = self._in_flight.get(req.base_key)
            if slots and leader in slots:
                slots.remove(leader)
                if not slots:
                    self._in_flight.pop(req.base_key, None)
            if (
                entry is not None
                and query_cache_ttl_seconds > 0
                and query_cache_max_entries > 0
            ):
                self._evict_expired_locked(now)
                existing = self._entries.get(req.base_key)
                if (
                    existing is None
                    or existing.text != entry.text
                    or entry.dimension >= existing.dimension
                ):
                    self._entries[req.base_key] = entry
                    self._entries.move_to_end(req.base_key)
                    evicted = 0
                    while len(self._entries) > query_cache_max_entries:
                        self._entries.popitem(last=False)
                        evicted += 1
                    if evicted:
                        metrics.record_cache_eviction(evicted)
            leader.entry = entry
            leader.failure_kind = failure_kind
            leader.event.set()

    def materialize_coalesced(self, req, slot):
        return (
            self._materialize_response(req, slot.entry, coalesced=True)
            if slot.entry is not None
            else (None, None)
        )


warmup_lock = threading.Lock()
state_lock = threading.Lock()
readiness_generation = 0
validated_generation = None
current_model_digest = None

scheduler = EmbeddingScheduler()
query_cache = QueryReuseCache()
metrics = MetricsRegistry()


def reset_runtime_state():
    global readiness_generation, validated_generation, current_model_digest
    with state_lock:
        readiness_generation += 1
        validated_generation = None
        current_model_digest = None
    scheduler.reset()
    query_cache.clear(count_invalidation=False)
    metrics.reset()


def is_validated():
    with state_lock:
        return validated_generation == readiness_generation


def current_model_identity():
    with state_lock:
        return current_model_digest, readiness_generation


def _update_model_digest(digest):
    global current_model_digest
    changed = False
    with state_lock:
        if digest is not None and digest != current_model_digest:
            if current_model_digest is not None:
                changed = True
            current_model_digest = digest
    if changed:
        query_cache.clear(count_invalidation=True)


def invalidate_readiness():
    global readiness_generation, validated_generation, current_model_digest
    with state_lock:
        readiness_generation += 1
        validated_generation = None
        current_model_digest = None
    query_cache.clear(count_invalidation=True)


def resident():
    global current_model_digest
    with upstream_request("GET", "/api/ps") as response:
        payload = json.load(response)
    model = find_resident_model(payload)
    if model is None:
        had_digest = False
        with state_lock:
            if current_model_digest is not None:
                current_model_digest = None
                had_digest = True
        if had_digest:
            query_cache.clear(count_invalidation=True)
        return False
    digest = model.get("digest")
    if isinstance(digest, str) and digest.strip():
        _update_model_digest(digest.strip())
    return True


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
        if not warmup_lock.acquire(blocking=False):
            return False, "model warming"
        try:
            if cached_ready():
                return True, "ok"
            with state_lock:
                readiness_generation += 1
                validated_generation = None
                generation = readiness_generation
            query_cache.clear(count_invalidation=True)
            body = json.dumps(
                {
                    "model": embedding_model,
                    "input": ["import"],
                    "dimensions": embedding_dimension,
                }
            ).encode()
            ticket, cancel_reason, _ = scheduler.acquire(
                "warmup", time.monotonic() + timeout_seconds
            )
            if ticket is None:
                return False, f"warmup scheduler failed: {cancel_reason}"
            try:
                with upstream_request(
                    "POST", "/v1/embeddings", body, {"content-type": "application/json"}
                ) as response:
                    if not valid_embeddings(
                        response.read(), "/v1/embeddings", embedding_dimension, 1
                    ):
                        return False, "invalid embedding from Ollama"
            finally:
                scheduler.release(ticket)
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


def classify_request(listener_class, headers, input_count, total_chars):
    if listener_class != "interactive":
        return "background", False
    if (headers.get("x-saigak-traffic-class") or "").strip().lower() == "background":
        return "background", False
    if input_count > interactive_max_inputs or total_chars > interactive_max_chars:
        return "background", True
    return "interactive", False


def parse_caller_deadline_seconds(headers):
    raw = headers.get("x-saigak-deadline-ms")
    if raw is None:
        return None
    try:
        ms = float(raw.strip())
    except ValueError:
        return None
    if not math.isfinite(ms) or ms <= 0:
        return None
    return max(0.1, min(timeout_seconds, ms / 1000.0))


def extract_reusable_query(prepared, traffic_class):
    payload = prepared.payload
    if (
        traffic_class != "interactive"
        or prepared.request_path != "/v1/embeddings"
        or not isinstance(payload, dict)
        or not set(payload.keys()).issubset(reusable_request_keys)
    ):
        return None
    encoding_format = payload.get("encoding_format")
    if encoding_format is not None and encoding_format != "float":
        return None
    model_name = payload.get("model")
    if not isinstance(model_name, str) or model_name != embedding_model:
        return None
    if prepared.string_inputs is None or len(prepared.string_inputs) != 1:
        return None
    user = payload.get("user")
    if user is not None and not isinstance(user, str):
        return None
    if prepared.expected_dimension is None:
        return None
    digest, generation = current_model_identity()
    if digest is None:
        return None
    text = prepared.string_inputs[0]
    user_scope = user or ""
    text_digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return _ReuseRequest(
        (model_name, digest, generation, user_scope, text_digest),
        model_name,
        digest,
        generation,
        user_scope,
        text,
        prepared.expected_dimension,
    )


def _socket_disconnected(conn):
    if conn is None:
        return False
    try:
        if conn.fileno() < 0:
            return True
        readable, _, errored = select.select([conn], [], [conn], 0.0)
        if errored:
            return True
        if not readable:
            return False
        return conn.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b""
    except (BlockingIOError, InterruptedError):
        return False
    except (AttributeError, OSError):
        return True


def _merge_openai_slice_responses(slice_payloads):
    merged_data = []
    prompt_tokens = 0
    total_tokens = 0
    has_usage = False
    model_name = None
    object_type = "list"
    for payload in slice_payloads:
        if isinstance(payload.get("object"), str):
            object_type = payload["object"]
        if isinstance(payload.get("model"), str):
            model_name = payload["model"]
        data = payload.get("data") or []
        ordered = sorted(
            enumerate(data),
            key=lambda pair: pair[1].get("index", pair[0])
            if isinstance(pair[1], dict)
            else pair[0],
        )
        for _, item in ordered:
            copied = dict(item)
            copied["index"] = len(merged_data)
            merged_data.append(copied)
        usage = payload.get("usage")
        if isinstance(usage, dict):
            has_usage = True
            if isinstance(usage.get("prompt_tokens"), int):
                prompt_tokens += usage["prompt_tokens"]
            if isinstance(usage.get("total_tokens"), int):
                total_tokens += usage["total_tokens"]
    result = {"object": object_type, "data": merged_data}
    if model_name is not None:
        result["model"] = model_name
    if has_usage:
        result["usage"] = {"prompt_tokens": prompt_tokens, "total_tokens": total_tokens}
    return json.dumps(result).encode()


def _merge_ollama_embed_slice_responses(slice_payloads):
    merged_embeddings = []
    model_name = None
    sums = {"total_duration": 0, "load_duration": 0, "prompt_eval_count": 0}
    present = set()
    for payload in slice_payloads:
        if isinstance(payload.get("model"), str):
            model_name = payload["model"]
        merged_embeddings.extend(decode_vectors(payload, "/api/embed") or [])
        for key in sums:
            if isinstance(payload.get(key), int):
                present.add(key)
                sums[key] += payload[key]
    result = {"embeddings": merged_embeddings}
    if model_name is not None:
        result["model"] = model_name
    for key in present:
        result[key] = sums[key]
    return json.dumps(result).encode()


class Handler(BaseHTTPRequestHandler):
    server_version = "saigak-embedding-proxy/2"
    listener_class = "background"

    def write_bytes(self, status, raw, content_type, extra_headers=None):
        try:
            self.send_response(status)
            self.send_header("content-type", content_type)
            for key, value in extra_headers or ():
                self.send_header(key, value)
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def write_json(self, status, payload, extra_headers=None):
        self.write_bytes(
            status,
            json.dumps(payload).encode(),
            "application/json",
            extra_headers=extra_headers,
        )

    def do_GET(self):
        request_path = self.path.partition("?")[0]
        if request_path == "/livez":
            self.write_json(200, {"status": "ok"})
            return
        if request_path == "/readyz":
            ok, reason = ready()
            self.write_json(
                200 if ok else 503,
                {"status": "ok" if ok else "error", "reason": reason},
            )
            return
        if request_path == "/metrics":
            self.write_bytes(
                200,
                metrics.prometheus_text().encode(),
                "text/plain; version=0.0.4; charset=utf-8",
            )
            return
        if request_path == "/stats":
            self.write_json(200, metrics.snapshot())
            return
        self.proxy()

    def do_POST(self):
        self.proxy()

    def _call_upstream_once(self, method, path, body, headers, total_deadline):
        remaining = total_deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("request deadline exceeded before upstream call")
        _request_timeout.value = min(timeout_seconds, max(0.1, remaining))
        try:
            with upstream_request(method, path, body, headers) as response:
                return response.status, list(response.headers.items()), response.read()
        finally:
            _request_timeout.value = None

    def _finish_cached_hit(
        self,
        prepared,
        traffic_class,
        hit_kind,
        outcome,
        raw,
        wait_s,
        started_at,
    ):
        total_s = time.monotonic() - started_at
        metrics.record_cache_hit(hit_kind)
        metrics.record_request(
            traffic_class,
            outcome,
            inputs=prepared.input_count,
            upstream_calls=0,
            queue_wait_s=wait_s,
            service_s=0.0,
            total_s=total_s,
        )
        self._log_embedding(
            prepared.request_path,
            200,
            traffic_class,
            prepared.input_count,
            prepared.expected_dimension,
            hit_kind,
            wait_s,
            0.0,
            total_s,
        )
        self.write_bytes(
            200,
            raw,
            "application/json",
            extra_headers=[
                ("x-saigak-class", traffic_class),
                ("x-saigak-cache", hit_kind),
            ],
        )

    def _try_reuse_or_coalesce(
        self,
        prepared,
        traffic_class,
        reuse_req,
        queue_deadline,
        started_at,
        is_disconnected,
    ):
        for _attempt in range(2):
            hit_kind, cached_raw, slot, is_leader = (
                query_cache.lookup_or_register_in_flight(reuse_req)
            )
            if cached_raw is not None:
                outcome = "projected_hit" if hit_kind == "projected" else "cache_hit"
                self._finish_cached_hit(
                    prepared,
                    traffic_class,
                    hit_kind,
                    outcome,
                    cached_raw,
                    0.0,
                    started_at,
                )
                return True, None
            if is_leader:
                return False, slot
            if slot is None:
                return False, None

            wait_started = time.monotonic()
            while not slot.event.is_set():
                remaining = queue_deadline - time.monotonic()
                if remaining <= 0:
                    metrics.record_request(
                        traffic_class,
                        "timeout",
                        queue_wait_s=time.monotonic() - wait_started,
                        total_s=time.monotonic() - started_at,
                    )
                    self.write_json(
                        504,
                        {
                            "error": {
                                "message": "embedding request deadline exceeded while waiting on in-flight query",
                                "code": "deadline_exceeded",
                            }
                        },
                        extra_headers=[("x-saigak-class", traffic_class)],
                    )
                    return True, None
                if is_disconnected():
                    metrics.record_request(
                        traffic_class,
                        "cancelled",
                        queue_wait_s=time.monotonic() - wait_started,
                        total_s=time.monotonic() - started_at,
                    )
                    return True, None
                slot.event.wait(timeout=min(remaining, 0.05))

            if (
                slot.entry is not None
                and current_model_identity()[1] == reuse_req.generation
            ):
                coalesced_kind, coalesced_raw = query_cache.materialize_coalesced(
                    reuse_req, slot
                )
                if coalesced_raw is not None:
                    self._finish_cached_hit(
                        prepared,
                        traffic_class,
                        coalesced_kind,
                        "coalesced_hit",
                        coalesced_raw,
                        time.monotonic() - wait_started,
                        started_at,
                    )
                    return True, None
            if slot.failure_kind == "invalid_vector":
                metrics.record_request(
                    traffic_class,
                    "invalid_vector",
                    total_s=time.monotonic() - started_at,
                )
                self.write_json(
                    502, {"error": {"message": "invalid embedding from Ollama"}}
                )
                return True, None
            if reuse_req.generation != current_model_identity()[1]:
                return False, None
        return False, None

    def _handle_embedding_post(self, path, request_path, body, headers):
        started_at = time.monotonic()
        prepared, error_message = parse_embedding_request(request_path, body)
        if error_message is not None:
            cls = (
                "interactive" if self.listener_class == "interactive" else "background"
            )
            metrics.record_request(
                cls, "client_error", total_s=time.monotonic() - started_at
            )
            self.write_json(400, {"error": {"message": error_message}})
            return

        traffic_class, demoted = classify_request(
            self.listener_class,
            self.headers,
            prepared.input_count,
            prepared.total_chars,
        )
        if demoted:
            metrics.record_demotion()

        caller_deadline_s = parse_caller_deadline_seconds(self.headers)
        base_queue_timeout = (
            interactive_queue_timeout_seconds
            if traffic_class == "interactive"
            else background_queue_timeout_seconds
        )
        effective_total_timeout = (
            min(timeout_seconds, caller_deadline_s)
            if caller_deadline_s is not None
            else timeout_seconds
        )
        total_deadline = started_at + effective_total_timeout
        queue_deadline = min(started_at + base_queue_timeout, total_deadline)

        def is_disconnected():
            return _socket_disconnected(self.connection)

        reuse_req = extract_reusable_query(prepared, traffic_class)
        leader_slot = None
        if reuse_req is not None:
            handled, leader_slot = self._try_reuse_or_coalesce(
                prepared,
                traffic_class,
                reuse_req,
                queue_deadline,
                started_at,
                is_disconnected,
            )
            if handled:
                return

        def finish_leader(*, entry=None, failure_kind=None):
            nonlocal leader_slot
            if leader_slot is not None:
                query_cache.finish_in_flight(
                    reuse_req, leader_slot, entry=entry, failure_kind=failure_kind
                )
                leader_slot = None

        try:
            should_split = (
                prepared.string_inputs is not None
                and len(prepared.string_inputs) > max_upstream_batch_size
                and request_path in ("/v1/embeddings", "/api/embed")
                and isinstance(prepared.payload, dict)
            )
            slices = (
                [
                    prepared.string_inputs[idx : idx + max_upstream_batch_size]
                    for idx in range(
                        0, len(prepared.string_inputs), max_upstream_batch_size
                    )
                ]
                if should_split
                else [None]
            )

            total_queue_wait_s = 0.0
            total_service_s = 0.0
            upstream_calls = 0
            slice_payloads = []
            single_result = (200, [], b"")

            for slice_items in slices:
                if is_disconnected():
                    metrics.record_request(
                        traffic_class,
                        "cancelled",
                        queue_wait_s=total_queue_wait_s,
                        service_s=total_service_s,
                        total_s=time.monotonic() - started_at,
                    )
                    finish_leader(failure_kind="cancelled")
                    return

                slice_deadline = (
                    queue_deadline
                    if slice_items is None
                    else min(time.monotonic() + base_queue_timeout, total_deadline)
                )
                ticket, cancel_reason, wait_s = scheduler.acquire(
                    traffic_class, slice_deadline, is_disconnected=is_disconnected
                )
                total_queue_wait_s += wait_s
                if ticket is None:
                    total_s = time.monotonic() - started_at
                    if cancel_reason == "overloaded":
                        metrics.record_request(
                            traffic_class,
                            "overloaded",
                            queue_wait_s=total_queue_wait_s,
                            total_s=total_s,
                        )
                        finish_leader(failure_kind="overloaded")
                        self.write_json(
                            503,
                            {
                                "error": {
                                    "message": f"Saigak {traffic_class} embedding queue is full",
                                    "type": "server_error",
                                    "code": "queue_overloaded",
                                }
                            },
                            extra_headers=[
                                ("retry-after", "1"),
                                ("x-saigak-class", traffic_class),
                            ],
                        )
                    elif cancel_reason == "disconnected":
                        metrics.record_request(
                            traffic_class,
                            "cancelled",
                            queue_wait_s=total_queue_wait_s,
                            total_s=total_s,
                        )
                        finish_leader(failure_kind="cancelled")
                    else:
                        metrics.record_request(
                            traffic_class,
                            "timeout",
                            queue_wait_s=total_queue_wait_s,
                            total_s=total_s,
                        )
                        finish_leader(failure_kind="timeout")
                        self.write_json(
                            504,
                            {
                                "error": {
                                    "message": f"Saigak {traffic_class} embedding queue deadline exceeded",
                                    "code": "deadline_exceeded",
                                }
                            },
                            extra_headers=[("x-saigak-class", traffic_class)],
                        )
                    return

                try:
                    if is_disconnected():
                        metrics.record_request(
                            traffic_class,
                            "cancelled",
                            queue_wait_s=total_queue_wait_s,
                            service_s=total_service_s,
                            total_s=time.monotonic() - started_at,
                        )
                        finish_leader(failure_kind="cancelled")
                        return
                    if time.monotonic() >= total_deadline:
                        raise TimeoutError("Saigak embedding request deadline exceeded")
                    if slice_items is None:
                        slice_body = prepared.body
                        expected_count = (
                            len(prepared.string_inputs)
                            if prepared.string_inputs is not None
                            else None
                        )
                    else:
                        slice_payload = dict(prepared.payload)
                        slice_payload["input"] = slice_items
                        slice_body = json.dumps(slice_payload).encode()
                        expected_count = len(slice_items)
                    service_started = time.monotonic()
                    status, response_headers, raw = self._call_upstream_once(
                        self.command, path, slice_body, headers, total_deadline
                    )
                    total_service_s += time.monotonic() - service_started
                    upstream_calls += 1
                finally:
                    scheduler.release(ticket)

                if not valid_embeddings(
                    raw, request_path, prepared.expected_dimension, expected_count
                ):
                    invalidate_readiness()
                    metrics.record_request(
                        traffic_class,
                        "invalid_vector",
                        upstream_calls=upstream_calls,
                        queue_wait_s=total_queue_wait_s,
                        service_s=total_service_s,
                        total_s=time.monotonic() - started_at,
                    )
                    finish_leader(failure_kind="invalid_vector")
                    self.write_json(
                        502, {"error": {"message": "invalid embedding from Ollama"}}
                    )
                    return

                if should_split:
                    slice_payloads.append(json.loads(raw))
                else:
                    single_result = (status, response_headers, raw)

            if should_split:
                final_status = 200
                final_headers = [("content-type", "application/json")]
                final_raw = (
                    _merge_openai_slice_responses(slice_payloads)
                    if request_path == "/v1/embeddings"
                    else _merge_ollama_embed_slice_responses(slice_payloads)
                )
            else:
                final_status, final_headers, final_raw = single_result

            if leader_slot is not None and final_status == 200:
                if current_model_identity()[1] == reuse_req.generation:
                    parsed = json.loads(final_raw)
                    vectors = decode_vectors(parsed, "/v1/embeddings")
                    if (
                        vectors
                        and len(vectors) == 1
                        and valid_vector(vectors[0], prepared.expected_dimension)
                    ):
                        usage = parsed.get("usage")
                        response_model = (
                            parsed.get("model")
                            if isinstance(parsed.get("model"), str)
                            else reuse_req.model
                        )
                        finish_leader(
                            entry=_CacheEntry(
                                reuse_req.text,
                                vectors[0],
                                len(vectors[0]),
                                response_model,
                                usage if isinstance(usage, dict) else None,
                                time.monotonic() + query_cache_ttl_seconds,
                            )
                        )
                finish_leader(failure_kind="invalidated")

            total_s = time.monotonic() - started_at
            metrics.record_request(
                traffic_class,
                "ok",
                inputs=prepared.input_count,
                upstream_calls=upstream_calls,
                queue_wait_s=total_queue_wait_s,
                service_s=total_service_s,
                total_s=total_s,
            )
            self._log_embedding(
                request_path,
                final_status,
                traffic_class,
                prepared.input_count,
                prepared.expected_dimension,
                "miss",
                total_queue_wait_s,
                total_service_s,
                total_s,
            )
            self.send_response(final_status)
            for key, value in final_headers:
                if key.lower() not in {
                    "transfer-encoding",
                    "connection",
                    "content-length",
                }:
                    self.send_header(key, value)
            self.send_header("x-saigak-class", traffic_class)
            self.send_header("x-saigak-cache", "miss")
            self.send_header("content-length", str(len(final_raw)))
            self.end_headers()
            self.wfile.write(final_raw)
        except urllib.error.HTTPError as error:
            finish_leader(failure_kind="upstream_error")
            with error:
                raw = error.read()
                content_type = (
                    error.headers.get("content-type") if error.headers else None
                ) or "application/json"
            metrics.record_request(
                traffic_class, "upstream_error", total_s=time.monotonic() - started_at
            )
            self.write_bytes(error.code, raw, content_type)
        except TimeoutError as error:
            finish_leader(failure_kind="timeout")
            metrics.record_request(
                traffic_class, "timeout", total_s=time.monotonic() - started_at
            )
            self.write_json(
                504,
                {"error": {"message": str(error), "code": "deadline_exceeded"}},
                extra_headers=[("x-saigak-class", traffic_class)],
            )
        except Exception as error:
            finish_leader(failure_kind="upstream_error")
            metrics.record_request(
                traffic_class, "upstream_error", total_s=time.monotonic() - started_at
            )
            self.write_json(
                502, {"error": {"message": str(error), "code": "upstream_unavailable"}}
            )
        finally:
            finish_leader(failure_kind="aborted")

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
        try:
            length = int(self.headers.get("content-length", "0"))
        except ValueError:
            self.write_json(400, {"error": {"message": "invalid content-length"}})
            return
        if length < 0:
            self.write_json(400, {"error": {"message": "invalid content-length"}})
            return
        if length > max_request_bytes:
            self.write_json(
                413,
                {
                    "error": {
                        "message": f"request body exceeds limit ({max_request_bytes} bytes)"
                    }
                },
            )
            return
        body = self.rfile.read(length) if length > 0 else None
        request_path = path.partition("?")[0]
        headers = {
            key: value
            for key, value in self.headers.items()
            if key.lower() in {"authorization", "content-type", "accept"}
        }
        if self.command == "POST" and request_path in embedding_paths:
            self._handle_embedding_post(path, request_path, body, headers)
            return
        try:
            with upstream_request(self.command, path, body, headers) as response:
                status = response.status
                response_headers = list(response.headers.items())
                raw = response.read()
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
            self.write_bytes(error.code, raw, content_type)
        except Exception as error:
            self.write_json(
                502, {"error": {"message": str(error), "code": "upstream_unavailable"}}
            )

    def _log_embedding(
        self,
        request_path,
        status,
        traffic_class,
        input_count,
        dimension,
        cache_state,
        queue_wait_s,
        service_s,
        total_s,
    ):
        print(
            "[saigak-proxy]",
            json.dumps(
                {
                    "event": "embedding",
                    "path": request_path,
                    "status": status,
                    "class": traffic_class,
                    "inputs": input_count,
                    "dimensions": dimension,
                    "cache": cache_state,
                    "queue_wait_ms": round(queue_wait_s * 1000.0, 2),
                    "service_ms": round(service_s * 1000.0, 2),
                    "total_ms": round(total_s * 1000.0, 2),
                },
                sort_keys=True,
            ),
            flush=True,
        )

    def log_message(self, fmt, *args):
        print("[saigak-proxy]", fmt % args, flush=True)


class BackgroundHandler(Handler):
    listener_class = "background"


class InteractiveHandler(Handler):
    listener_class = "interactive"


class SaigakHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def create_servers(host="0.0.0.0", background_port=None, interactive_port=None):
    bg_port = listen_port if background_port is None else background_port
    int_port = interactive_listen_port if interactive_port is None else interactive_port
    servers = [SaigakHTTPServer((host, bg_port), BackgroundHandler)]
    if int_port > 0:
        servers.append(SaigakHTTPServer((host, int_port), InteractiveHandler))
    return servers


def serve_forever():
    servers = create_servers()
    threads = [
        threading.Thread(target=server.serve_forever, daemon=True)
        for server in servers[1:]
    ]
    for thread in threads:
        thread.start()
    try:
        servers[0].serve_forever()
    finally:
        for server in servers:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    serve_forever()
