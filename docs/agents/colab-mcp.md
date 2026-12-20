# Colab MCP for AgentRuns

The standard `codex` and `google` AgentProviders start `colab-mcp-bridge` as a stdio MCP server named
`colab`. The bridge reads the Pod's rotating `agents.proompteng.ai/colab-mcp` token at
`/var/run/secrets/agents-colab-mcp/token`. The gateway uses TokenReview and checks the Pod, Job, active
AgentRun, Agent, and AgentProvider before forwarding requests to the
[hosted Colab MCP server](https://developers.google.com/colab/api/reference/mcp).

`mcpAdditionalRunnerBindings` maps an additional namespace's provider names to their service account names.
Colab and Auto Ontology use this same list for gateway ingress, read-only owner lookups, and token checks.
The private `agy-ultra` Agent uses an audience-bound token for each tool. Colab credentials stay with its gateway.
The runner uses its personal Ultra sign-in for model calls.

## Activation

1. Enable the Colab API and hosted MCP access for the quota project (`proompteng`). Use a Google user
   dedicated to this gateway, with a Colab entitlement and permission to use that quota project.
2. Store that user's authorized-user ADC JSON in the 1Password item `colab-mcp-adc`, field `credentials.json`.
   Only the gateway mounts this Secret. AgentRuns never receive the gateway's ADC or OAuth access token.
   The `agy-ultra` runner uses its subscription session for model access with ADC disabled.
3. Promote the controller and runner images together through the normal Agents release path. The
   controller must recognize the additional token projection, and the runner must contain the bridge.

`/healthz` remains healthy without credentials so the Service can return
`colab_credentials_unavailable` on a tool call. `/readyz` returns 503 until it can parse the mounted
ADC file; it does not exchange a token on each probe. The optional volume allows 1Password provisioning
and rotation without a gateway restart. The audit record contains the verified run identity, tool,
status, duration, and an allowlisted `errorCode`, not requests, results, or credentials. The gateway
exposes the same tool outcomes on `/metrics` as `agents_colab_mcp_tool_calls_total`. In Grafana's
**Agents Trajectories & Harness Health** dashboard, **Top MCP error codes** separates upstream
preconditions such as accelerator stockouts from deadlines, authentication failures, and quota or rate
limits. `GATEWAY_RUNTIME_LIMIT` means the gateway's concurrency cap; `UPSTREAM_ERROR` means the
gateway did not recognize a more specific cause.

## Shared quota and uploads

In the Agents deployment, all ten runtimes share one Google user and two independent rolling
62-second windows: two `create_runtime` starts and seven `execute_code` starts. These are not
per-runtime quotas. During sustained uploads Google rejected calls after about seven successes
per minute, well before the old 36-start ceiling. Treat seven as a measured operating point, not
a guaranteed Google quota. Check `upstream429s` on gateway audit events (including recovered calls)
before tuning it. Adding replicas would multiply uncoordinated dispatches.

The gateway rotates between waiting AgentRuns and preserves arrival order within each run's
queue. It acquires OAuth credentials at dispatch and does not hold the queue while code runs.
Ten simultaneous creates need four full windows (248 seconds) before the last pair starts. Allow
300 seconds for admission, including any retry waits, plus 630 seconds for execution. The stdio
bridge and provider timeouts are 960 and 990 seconds respectively.

When a client cancels a tool call or the bridge times out, the bridge aborts that call's HTTP
request. If the gateway sees the disconnect while the call is queued, it skips the call without
spending a start. After dispatch, cancellation does not refund a start or prove that code stopped.

A Google HTTP 429 pauses the affected queue for `Retry-After` or one window if absent. Only
`execute_code` requeues automatically, at most twice, with unchanged arguments. The gateway
does not replay a timeout, a server error, a kernel error or text mentioning rate limits.
On exhaustion, check JSON-RPC `error.data.retryAfterSeconds` (also the HTTP `Retry-After`
header). Resolve ambiguous executions before resubmitting code.

The 4 MiB limit covers the **whole JSON-RPC request**; it is not a guarantee that Colab will
accept a cell of that size. Compress before Base64 encoding, use the largest chunk verified
for the target workload, write at absolute offsets, and verify the final SHA-256. Do not
pipeline dependent cells. Budget the lease for the whole wave: ten 17 MiB uploads at 180 KiB
per chunk require 970 starts, over two hours at the shared rate. If the lease cannot cover
that, reduce the payload or stagger uploads **before** provisioning GPUs.

## Runtime cap, isolation, and network scope

Use `list_runtimes` before creating a runtime. Use separate sessions for isolated kernels and clean up
unused sessions and runtimes. The gateway deterministically prefixes created `runtimeId` values with
`run-<sha256(namespace/agentRun/agentRunUid)[0:12]>-`, rejects runtime and session tool calls targeting resources
outside the verified AgentRun's prefix, filters `list_runtimes` to the caller's own runtimes, and strips
`connectionInfo` and proxy token fields from runtime responses. The runtime limit applies to the
shared Colab identity across all callers, not to each AgentRun. The gateway counts listed runtimes and
creations not yet visible to Colab's list endpoint. If creation is unconfirmed, check `list_runtimes`
before retrying. A reservation is released after the runtime is observed, a deletion is confirmed, or
Google definitively rejects the create.

The gateway also checks explicit runtime leases at startup and once a minute. It reclaims only gateway-owned runtimes
whose client IDs follow `bayn-exp-<unix-expiration-seconds>-<16 lowercase hex digits>` and whose lease has expired.
An incomplete runtime listing never triggers deletion. A lease bounds the lifetime of a runtime whose client was
killed; it does not replace explicit `delete_runtime` and empty-list verification by a finishing client.

Run one replica with the `Recreate` strategy. Reservations are in memory; reconcile outstanding
creations with Colab after an unclean restart. Do not share the gateway's Google identity with other
runtime creators. The cap cannot coordinate with writers outside this process.

Kube-router NetworkPolicy matches ports and selectors, not Google hostnames. The gateway pins the
Google OAuth and Colab HTTPS endpoints and rejects redirects. The existing Agents rollout allow-all
policy remains in place; TokenReview and owner checks enforce access regardless of that policy.

## OpenResearch

The private dashboard opts in through `COLAB_OPENRESEARCH_ENABLED` on the Colab gateway.
A dedicated service account projects only the Colab audience. The gateway checks the running Pod UID,
its ReplicaSet and the live `openresearch/openresearch` Deployment before accepting a call. It uses a
Pod-specific runtime prefix. All projects on that private machine share this identity. The gateway can
read the owner chain but cannot list workloads or mount dashboard data. Existing AgentRun ownership
checks and other MCP gateways are unchanged. See [GPU compute](../../argocd/applications/agents/openresearch/README.md#gpu-compute).
