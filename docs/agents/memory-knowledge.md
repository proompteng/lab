# Production engineering knowledge

Agents owns the canonical notes, their revision history, and generated-page evidence. Hindsight is the private,
rebuildable retrieval and synthesis engine. The entire existing corpus is projected; every subsequent save,
scope edit and retirement enters the same durable queue. Production enables this path for all normal hybrid
retrieval through the Agents API, AgentRun memory gateway, Agent Shell and Agent Shell Tunnel.

## Data and correctness

The additive `20261213_agents_memory_knowledge` migration installs revision and outbox triggers in the same
transaction as the full backfill. `memories.entries` content, original timestamps, 4096-dimensional embeddings,
retirement reasons and replacement links remain canonical. Hindsight uses separate 1024-dimensional vectors.

`memories.knowledge_events` contains immutable snapshots, checksums, an operation UUID, completion state,
retry time and fenced worker leases. Workers claim only the first unfinished revision for each note. Hindsight
documents use `<note UUID>:<revision>`; delayed remote writes cannot overwrite a later revision. A stable
upstream operation UUID makes acceptance-before-ack retries idempotent. Retired rows project tombstones;
completed later revisions remove obsolete source documents. Failed work remains visible and retries with backoff.

Existing notes already contain extracted engineering findings. The `agents_notes` strategy uses Hindsight's
verbatim `chunks` mode, preserving their wording. Native Hindsight workers manage retention and observation
consolidation using their PostgreSQL operation queue. No paid external model provider or new orchestration
service is required. Local Saigak provides embeddings and local Flamingo provides synthesis/consolidation.

Hindsight sends `chat_template_kwargs.enable_thinking=false` to Flamingo for structured memory work. Its upstream
30-second reflection call default is shorter than observed local responses, so production allows 300 seconds per call
and 420 seconds for the reflection loop, inside the Agents client's 450-second synthesis deadline. Asynchronous
consolidation allows 600 seconds per model call; its existing single-call concurrency cap still applies. Both Hindsight
deployments carry an explicit config checksum so these environment settings take effect on rollout.

Hybrid retrieval combines the existing canonical search with Hindsight results using reciprocal rank fusion.
Hindsight references must match an active canonical revision, completed projection checksum and all requested
scope filters. Explicit lexical retrieval remains available during an embedding/service outage. Normal hybrid
retrieval first obtains the canonical 4096-dimensional query vector over Saigak's interactive lane, then runs
canonical PostgreSQL search and Hindsight 1024-dimensional recall concurrently with Hindsight bounded to
`AGENTS_HINDSIGHT_RECALL_TIMEOUT_MS` (default 4 seconds, clamped well inside the caller's 15-second context
deadline). If Hindsight times out, returns an upstream error, or returns a malformed payload while canonical
search succeeds, retrieval returns the canonical notes with explicit `degraded` status and a diagnostic message
rather than discarding usable notes or silently reporting full hybrid health. Caller cancellation and canonical
embedding/database errors still fail explicitly.

Reflection first recalls and validates a bounded source set. It then calls Hindsight with an exact allowlist of
immutable `source:<UUID>:<revision>` tags. Only raw world/experience facts are eligible; mental-model and
observation expansion are excluded. Linked Knowledge Banks are empty. The entire allowlist is checked again
after generation and saved as page evidence. Every page read revalidates it, withholding the whole generated
body when any source changes or retires. This proves source eligibility and version freshness; generated claims
still require review against their evidence and current source code. Synthesis (`memory_reflect`) and knowledge
pages (`memory_page`) remain strict and never degrade silently when Hindsight is unavailable.

Reflection uses the low retrieval budget (five iterations with Hindsight 1.3.2's default server settings, including
the closing synthesis) and requests at most 250 words, six cited sources, and 1024 answer tokens. This bounds repeated
searching and leaves the local model time for closing synthesis. Hindsight's hydrated `based_on.memories` records must map
back to the validated canonical revision and checksum. Native fact UUIDs in the answer are replaced with their
canonical note UUIDs; missing or invalid provenance, including bracketed UUID citations absent from the hydrated
facts, fails the request. All allowed sources, including uncited
ones, remain in the saved evidence and are revalidated on every page read.

## Interfaces

- Existing `/v1/memory-notes`, `retrieve_context`, `retrieve_memory` and note lifecycle operations preserve their
  provenance and filtering contracts while surfacing explicit `status` (`ready` vs `degraded`) and diagnostic
  messages whenever Hindsight recall degrades and canonical notes are returned.
- `memory_reflect` answers a focused repository question and returns source IDs, revisions and checksums.
- `memory_page` lists/reads named pages and creates or refreshes pages from a supplied source query.
- `POST /v1/memory-knowledge` accepts `action: reflect` with `repository` and `query`, or `action: page`
  with `repository`, optional `name`, optional `query`, and optional `refresh`.
- AgentRun synthesis stays within its verified repository. Existing authenticated identity, disclosure checks,
  OAuth read/write scopes, and memory read-only restrictions remain enforced.

Every repository with active source notes receives an `engineering` page. The projector refreshes pages every
15 minutes, retries failed refreshes after five minutes, and preserves custom queries. A page can be stale while
its source projection catches up; its old body is withheld. Historical notes remain evidence of their recorded
time and commit, even when their canonical revision is current. Atlas separately verifies current code.

## Runtime and release

The Agents application owns two Hindsight API replicas, two native workers and two outbox projectors. The
official multiarch `ghcr.io/vectorize-io/hindsight-api:1.3.2-slim` image is pinned by digest. RRF avoids runtime
reranker downloads. A generated, retained ExternalSecret supplies private API authentication. Network policies
limit Hindsight clients and restrict provider/database egress; there is no public Hindsight ingress.

Saigak uses FP32 GPU BLAS intermediates for Qwen3-Embedding and validates the `import` precision canary.
Because Ollama `0.40.19` executes embedding inputs serially on one GPU slot, Saigak's proxy (`argocd/applications/saigak/proxy.py`)
enforces bounded shared scheduling, micro-batch splitting (`max_upstream_batch_size=1`), queue depth caps (`503`
with `Retry-After`), per-class and `X-Saigak-Deadline-Ms` deadlines (`504`), client-disconnect cancellation, and
Prometheus metrics (`/metrics`, `/stats`) without logging query content:

- **Trustworthy traffic isolation**: Port `11434` is background-only and ignores priority headers. Port `11436` is
  the interactive lane restricted by Kubernetes `NetworkPolicy` to `agents` (`control-plane` and `memory-mcp-gateway`),
  `agents-hindsight` (`component: api` only, not `agents-hindsight-worker`), and `jangar`. Interactive callers also
  auto-demote to background if they exceed single-query batch/character limits. A bounded burst cap
  (`interactive_burst_limit=4`) ensures background Atlas indexing and Hindsight backfill cannot starve indefinitely.
- **Hindsight split query/passage lanes**: `agents-hindsight` API enables Hindsight v1.3.2 `SplitEmbeddings`
  for interactive recall with a dedicated query concurrency cap (`4`) and retry cap (`1`), decoupled from the
  passage retain semaphore (`1`) and `agents-hindsight-worker`. Once `Application/saigak` (which uses manual
  Argo CD sync) is reconciled with port `11436`, setting `HINDSIGHT_API_QUERY_EMBEDDINGS_OPENAI_BASE_URL` on
  `agents-hindsight` API and `OPENAI_EMBEDDING_INTERACTIVE_API_BASE_URL` in `argocd/applications/agents/values.yaml`
  to `http://saigak.saigak.svc.cluster.local:11436/v1` cuts interactive queries onto the priority lane (egress
  NetworkPolicies for TCP `11436` are pre-provisioned on both workloads), while note persistence explicitly marks
  `background`.
- **Verified 4096-to-1024 interactive query reuse**: Hindsight v1.3.2's public `RecallRequest` schema does not accept
  a precomputed `query_embedding`. Because Agents embeds the exact query at 4096 dimensions immediately before
  Hindsight requests the same query at 1024 dimensions (empty default `query_prefix`, `encoding_format="float"`),
  Saigak maintains a short bounded (15s TTL, 256-entry LRU) interactive reuse cache keyed by exact
  `(model, model_digest, readiness_generation, user_scope, sha256)` plus exact UTF-8 string equality. Hits for
  `dimensions=1024` or `2048` slice and L2-normalize the validated 4096-d vector (verified live against Saigak
  Ollama `0.40.19` across 7 test queries at max absolute error <= `5.91e-8`, cosine >= `0.9999999999999991`, and
  0 ranking mismatches) and re-validate finiteness/norm before returning. Multi-input batches, background traffic,
  `/api/embed`, custom dimensions outside `{1024, 2048}`, non-float encoding, mismatched `user` scopes, and
  over-limit truncated queries are never reused and always execute directly on Ollama. Readiness invalidation or
  model digest changes flush the cache immediately.

Canonical `agents-db-next` and derived `agents-hindsight-db` each run three CNPG instances on distinct hosts.
Quorum synchronous replication requires one standby acknowledgement, with failover quorum enabled.
Planned primary updates use a standby switchover. Daily
cold Ceph volume snapshots prefer a standby, temporarily fencing that instance while the other two serve.
WAL is colocated with PGDATA, making each cold snapshot independently restorable without a WAL archive.
If no suitable standby exists, CNPG's prefer-standby policy falls back to the primary. Snapshots share the storage failure domain and are retained by
their Backup resources; they are not an independently stored disaster-recovery archive. The canonical store
and outbox must be restored together. Hindsight can then be rebuilt from that restored authority.

Source changes ship through the existing Agents main build, image cohort, Kargo Freight/Stage and
`kargo/agents` Argo application. The projector uses the same promoted controller image as the memory gateway.
Do not manually bump release digests or apply production workload manifests from a worktree.

## Operations

`agents-memory-projector:9098/status` exposes canonical total, active total, current projected revisions,
pending events, failed events and oldest pending age. `/metrics` exposes the same gauges with the
`agents_memory_knowledge_` prefix. `/health/live` is process liveness; `/health/ready` checks recent DB work.
The memory gateway `/readyz` checks both the canonical database and the authenticated Hindsight bank
configuration endpoint (`GET /v1/default/banks/agents/config`). The bank root supports writes, not GET.
Cluster Alloy scrapes both projectors into Mimir. Alerts cover loss of every projector and pending revisions
without progress; the availability alert activates after the deployment exists.

Full migration acceptance requires `current == notes`, `pending == 0`, `failed == 0` at the observation cut,
then successful scoped recall, reflection, page refresh/read, and retirement exclusion through the deployed
interfaces. Concurrent new writes may briefly add pending work. Inspect the oldest event age when assessing lag.
Errors record stable codes rather than source content or provider credentials.

For a projection rebuild, preserve canonical notes and all revision identities. Recreate the bank with the
same local providers and settings, and reset the projection event completion/retry state through a reviewed
operational change. Replay events in order, including tombstones. Retaining the old external operation UUIDs
is appropriate only if the Hindsight operation database was also restored consistently; a brand-new Hindsight
database has no operations and accepts those UUIDs anew. Never mark events complete solely from queue submission.

## Validation

`memory-knowledge.integration.test.ts` runs on real PostgreSQL with pgvector. It covers complete backfill,
material revision triggers, concurrent claims, remote acceptance before a crash, expired acknowledgements,
immediate retirement exclusion, closed reflection scopes and cached-page invalidation. The existing note
API/CLI/MCP integration suite covers deduplication, source history, pagination and read-only access. Run with
`AGENTS_STORE_TEST_DATABASE_URL` pointing to a disposable PostgreSQL instance; the suites create and drop
their own databases. Production admission and live recovery checks complement these tests.

Upstream contracts: [Hindsight v1.3.2](https://github.com/hindsightai/hindsight/tree/v1.3.2),
[API schema](https://github.com/hindsightai/hindsight/blob/v1.3.2/hindsight-docs/static/openapi.json).
