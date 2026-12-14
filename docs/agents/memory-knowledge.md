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
30-second reflection call default is shorter than observed local responses, so production allows 180 seconds per call
and 210 seconds for the reflection loop, inside the Agents client's 240-second synthesis deadline. Asynchronous
consolidation allows 600 seconds per model call; its existing single-call concurrency cap still applies. Both Hindsight
deployments carry an explicit config checksum so these environment settings take effect on rollout.

Hybrid retrieval combines the existing canonical search with Hindsight results using reciprocal rank fusion.
Hindsight references must match an active canonical revision, completed projection checksum and all requested
scope filters. Explicit lexical retrieval remains available during an embedding/service outage. Hybrid retrieval
reports a failed dependency rather than silently representing a partial search as healthy.

Reflection first recalls and validates a bounded source set. It then calls Hindsight with an exact allowlist of
immutable `source:<UUID>:<revision>` tags. Only raw world/experience facts are eligible; mental-model and
observation expansion are excluded. Linked Knowledge Banks are empty. The entire allowlist is checked again
after generation and saved as page evidence. Every page read revalidates it, withholding the whole generated
body when any source changes or retires. This proves source eligibility and version freshness; generated claims
still require review against their evidence and current source code.

## Interfaces

- Existing `/v1/memory-notes`, `retrieve_context`, `retrieve_memory` and note lifecycle operations retain their shapes.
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
Atlas submits one input per embedding request. Each Hindsight process also submits one input per request
and shares a one-request semaphore across its embedding callers, allowing interactive work between bulk
inputs without changing source chunks, model weights, or dimensions. Check live query latency during a
backfill; these concurrency bounds do not provide priority scheduling or a latency guarantee.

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
