# Froussard Webhook Bridge

Froussard submits `<!-- codex:ready -->` / `:shipit:` as an `APPROVED` GitHub review
using `tuslagch`. It requires the PR's thumbs-up reaction, a completed Codex review
for the current head without unresolved findings, no unresolved review threads,
and completed passing CI. It skips drafts, conflicts, and PRs authored by
`tuslagch`. Completion webhooks recheck readiness without requiring a PR edit;
existing approvals are reconciled per commit. See the
[GitOps credential configuration](../../argocd/applications/froussard/README.md#github-identity).

Completion webhooks enqueue a signed command in Restate before returning success.
`FroussardApprovals` serializes commands by lowercase repository and PR number, durably
coalescing bursts per PR into a bounded delayed self-reconciliation (`FROUSSARD_APPROVAL_COALESCE_MS`,
default `5000` ms) that always retains the latest signed event and schedules a fresh window
for events racing an in-flight read. Its dedicated worker persists the pending GitHub review ID
before submission. Retries read that exact ID and reuse an accepted approval even if GitHub's
review list is stale. It rechecks readiness before submission and retries transient GitHub read
and write failures. The webhook server has no direct approval writer.

The worker runs `bun dist/approval-server.mjs` on port 9080 and requires
`GITHUB_TOKEN`, `GITHUB_WEBHOOK_SECRET`, and `RESTATE_REQUEST_IDENTITY_KEYS`.
The public server sends commands to `FROUSSARD_RESTATE_INGRESS`, defaulting to
the shared cluster ingress. Both processes use the existing Froussard credentials;
commands contain no GitHub credential. Restate request identity and a command HMAC
restrict the worker to authenticated deliveries.

## Risk reviews for proompteng/lab

Froussard sends two independently signed commands to Restate for lab PRs
when opened, reopened, marked ready, edited, pushed or sent for review. It
waits for durable delivery acknowledgements. The same GitHub delivery ID
deduplicates each command within its own PR object. Completion events,
including submissions of GitHub reviews, only recheck approval.

```mermaid
flowchart TD
  PR[GitHub PR change] --> F[Froussard webhook]
  F -->|approve/send| A[FroussardApprovals]
  Ready[Check, status or review event] --> A
  A -->|Original requirements met| Approve[Tuslagch APPROVE]
  F -->|assess/send| R[FroussardRiskReviews]
  R --> Paths{Highest path risk}
  Paths -->|Low| Report
  Paths -->|Medium to critical| Model[Internal Flamingo]
  Model -->|Verify findings and escalate if needed| Report[Tuslagch PR comment]
  R -->|Incomplete comparison or inference| Report
```

The two objects share a worker and run independently. The approval handler
never waits for the model or consumes the review. The risk handler maintains one
`tuslagch` conversation comment per PR, identified by a stable HTML marker
(`<!-- froussard:risk:v3 -->`) with hidden `base...head` revision metadata. It
creates the comment once and edits it in place across head/base updates,
incomplete-review repairs, and reruns without touching PR approvals, human
comments, other bot comments, or historical `v2` reviews. A clean review fits on
one line.

> No issues found in 14 files.

Findings list the count and compact `path:line` concern bullets. Paths-only,
missing-diff, and incomplete runs state their exact scope without risk alarms or
false all-clears; risk level and specialist routing remain in structured logs
and Restate receipts. Existing open PRs keep their cached Restate receipt for an
unchanged target so rollouts do not post a second active notice; later pushes
create one `v3` comment and leave prior `v2` reviews as immutable history.

| Minimum risk | Examples                                           | Flamingo reviewers                       |
| ------------ | -------------------------------------------------- | ---------------------------------------- |
| Low          | Ordinary documentation and tests                   | None                                     |
| Medium       | Application code and other unclassified files      | Correctness                              |
| High         | Trading, migrations, infrastructure                | Correctness and reliability              |
| Critical     | Permissions, credentials, capital, approval policy | Correctness, reliability and adversarial |

The highest risk among old and new paths sets the minimum. The worker verifies
file and line counts against the PR and sends numbered patches to the internal
`qwen38-flash-next-flamingo` model. The model gets no GitHub credentials.
If GitHub reports zero added and deleted lines and provides no text patch,
the path still affects risk. The review names up to two such files and counts
the rest. A missing patch for a file with changed lines makes the review incomplete.
Reviewers may raise the level. A separate request checks proposed defects against
the diff. GitHub receives sanitized locations and a fixed description of each
confirmed defect type. The worker never publishes model-generated prose.

Restate journals the comparison for replay. The cache records the latest
completed comment ID (and preserves pre-cutover review receipts) along with its
base, head, counts, model and policy, and clears any prior receipt on a cache
miss before publishing so incomplete or unacknowledged updates cannot leave a
stale comment on a force-push back to an earlier head. Bump the policy in
`src/approvals/risk-review.ts` when changing the review rules.
The worker runs up to three model requests concurrently, with a 60-second
timeout per request and two attempts per review step. It packs whole files
in batches of at most 192 KiB, with a 1 MiB total limit. Oversized or incomplete
comparisons and unavailable inference produce an incomplete advisory. A later
PR event can retry it. Look for `Advisory review published` or
`Advisory review incomplete` in the worker logs.

## Approval tests

Run `bun run test:restate` with Docker available to test concurrent deliveries
through two SDK processes, lost GitHub responses, SDK process crashes, an abrupt
Restate restart, and readiness changes after draft creation. These tests use a
real isolated Restate 1.8.1 server and local GitHub and Flamingo fixtures.

## Runtime and telemetry

Froussard uses Effect 4.1.4 for services, schemas, concurrency, and resource lifetimes. Its
Agents client uses the same version. There is no Effect 3 adapter in the runtime.

Telemetry uses Effect's native `OtlpTracer` and `OtlpMetrics` in the application's managed
runtime. It exports batched OTLP/HTTP JSON to Tempo and the existing Alloy-to-Mimir pipeline.
Froussard has no dependency on `@proompteng/otel` and does not initialize a separate SDK.
The runtime owns exporter shutdown and flushing. Effect handles transient HTTP retries;
failed export attempts are logged, and sustained receiver outages can still lose telemetry.

Enable the signals with `OTEL_TRACES_EXPORTER=otlp` and `OTEL_METRICS_EXPORTER=otlp`.
Configure full HTTP URLs with `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and
`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`. Effect reads the standard OTLP header, batch and interval
settings. Each HTTP attempt has a 10-second timeout. The signal-specific OTLP timeout settings
bound shutdown flushing. Legacy `LGTM_*` trace/metric endpoints and gRPC protocol selection
are removed. Loki logging retains its existing configuration.

Request spans cover handler execution and include response status and a bounded route name.
They accept upstream trace context without recording query strings, bodies or credentials.
Native metrics include HTTP request counts/duration and the existing Linear webhook counters
and delivery latency histogram. Resource metadata includes the service, namespace, pod and
source commit. Verify trace IDs in Tempo and matching pod metric series in Mimir after rollout.

Froussard is a TypeScript service running on Bun (Elysia HTTP runtime) that receives webhook
deliveries (GitHub, Linear issues, and Discord slash commands), verifies signatures, and forwards
trusted events to the owning downstream system. Froussard is the only public webhook ingress for
Agents automation; an AgentRun's `implementation.source` remains provenance, not an ingress
configuration object.

## End-to-end Data Flow

```mermaid
flowchart LR
  GH[GitHub webhook delivery] --> Froussard[Froussard webhook server]
  Linear[Linear issue delivery] --> Froussard
  Discord[Discord interaction] --> Froussard
  subgraph Kafka Topics
    Raw[github.webhook.events]
    LinearRaw[linear.webhook.events]
    DiscordTopic[discord.commands.incoming]
  end
  Froussard -->|raw body| Raw
  Froussard -->|verified raw issue event| LinearRaw
  Froussard -->|GitHub issue implementation AgentRun| Agents
  Froussard -->|agentrun label added| Agents
  Froussard -->|slash command| DiscordTopic
  DiscordTopic --> Facteur[Facteur Discord bridge]
  Facteur --> Agents[Agents AgentRun API]
  Agents --> Runner[agents-codex-runner]
  Runner -->|source-bound stdio bridge| LinearGateway[Agents Linear MCP gateway]
  LinearGateway -->|OAuth app actor| LinearMcp[Official Linear MCP]
```

The Argo CD application also provisions the `discord.commands.incoming` Kafka topic so Discord automation can publish into the shared cluster alongside GitHub event streams.

## Runtime Responsibilities

- Validate GitHub `x-hub-signature-256` headers using `@octokit/webhooks`.
- Validate Discord `x-signature-ed25519`/`x-signature-timestamp` headers using `discord-interactions` before parsing the payload.
- Validate Linear's raw-body HMAC, delivery UUID, header and payload timestamps, JSON content type,
  and body-size limit before parsing trusted fields.
- Emit the original JSON event (`github.webhook.events`) and submit GitHub issue implementation runs directly to the Agents `/v1/agent-runs` API.
- Audit verified Linear events to `linear.webhook.events`. Submit exactly one `codex-linear-agent`
  run when an Issue is created with `agentrun` or an update proves that label was newly added.
- Use `Linear-Delivery` as both the HTTP and AgentRun idempotency key. Descriptions, signatures,
  and actor emails are never logged.
- Normalize Discord slash command payloads (command name, options, interaction token, user metadata) and publish them into `discord.commands.incoming`.
- Provision and maintain the `discord.commands.incoming` Kafka topic for Facteur ingestion.
- Surface health checks on `/health/liveness` and `/health/readiness`.

## Local Development

```bash
bun install
bun run build
bun run start
```

> Bun 1.4.2 must be available on your PATH. The build step uses `tsdown` to emit ESM bundles and the runtime executes them via `bun dist/index.mjs`.

The local runtime exposes:

- `POST /webhooks/github` for GitHub event simulation.
- `POST /webhooks/linear` for Linear issue delivery simulation when
  `LINEAR_WEBHOOK_ENABLED=true`.
- `/health/liveness` and `/health/readiness` for probes.

## Deployment Notes

- Environment configuration is provided via the ArgoCD `froussard` application.
- Kafka credentials are mirrored from the Strimzi-managed `KafkaUser/kafka-codex-credentials`
  (reflected into both `kafka` and `argo-workflows` namespaces); a companion secret
  `kafka-codex-username` in `argo-workflows` defines the SASL username consumed by
  Argo Events workflow-completion sensors. Strimzi surfaces the username only inside
  the `sasl.jaas.config` field, so we persist a lightweight static secret to expose it
  under the `username` key that `userSecret.key` consumers expect while leaving Strimzi
  in charge of password rotation.
- GitHub issue implementation runs are submitted directly to the Agents service configured by `AGENTS_SERVICE_BASE_URL`.
- Linear sends Issue events to `https://froussard.proompteng.ai/webhooks/linear`. The signing
  secret is a dedicated `linear-webhook-secret`; it is not an OAuth or API credential.
- Linear intake is dormant by default. Set `LINEAR_WEBHOOK_ENABLED=true` only in the activation
  rollout that also provides `LINEAR_WEBHOOK_SECRET` and `KAFKA_LINEAR_WEBHOOK_TOPIC`.
- Generate the Linear SealedSecret with
  `bun packages/scripts/src/froussard/reseal-secrets.ts`. The default 1Password field is
  `op://infra/linear/webhook-secret`; override it with
  `FROUSSARD_LINEAR_WEBHOOK_SECRET_OP_PATH` and the output with
  `FROUSSARD_LINEAR_SEALED_SECRETS_OUTPUT`.
- Discord slash command signature verification requires `DISCORD_PUBLIC_KEY`. Set
  `KAFKA_DISCORD_COMMAND_TOPIC` to control the output topic for normalized command events.
- Webhook idempotency defaults to a 10 minute TTL with 10,000 entries. Override via
  `FROUSSARD_WEBHOOK_IDEMPOTENCY_TTL_MS` and `FROUSSARD_WEBHOOK_IDEMPOTENCY_MAX_ENTRIES`.

### Production deployment

Froussard is a Kargo-managed target. Merge source to `main` and wait for the passing build, the `froussard` Warehouse
Freight, the exact Stage promotion, the generated `kargo/froussard` branch, and Argo `Synced`/`Healthy` plus the
webhook live checks. Do not edit an image tag or digest, create a release/deployment PR, use Image Updater, or apply the
production manifest directly. Follow [`docs/release-automation.md`](../../docs/release-automation.md) for evidence and
rollback.

## Verification Checklist

1. Create a GitHub issue in `proompteng/lab` as the Codex trigger user using the **Codex Task** issue template so summary, scope, and validation fields are present.
2. Ensure the Agents service creates an `AgentRun` in the `agents` namespace.
3. Inspect the AgentRun job logs and artifacts to confirm the payload contains the implementation prompt.

For Linear, add `agentrun` to one canary issue and verify one AgentRun whose source contains only
`provider`, issue identifier, and issue URL. Verify the Job has the Linear MCP tools but no Linear
credential, then prove a caller-supplied second issue identifier is rejected. Removing `agentrun`
must revoke subsequent mutations.

## Codex Runtime

Codex implementation runs use the Agents-owned `agents-codex-runner` image and the `codex-agent` provider. Froussard no longer ships Argo `WorkflowTemplate` runtime definitions for Codex execution.
