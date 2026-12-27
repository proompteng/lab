# Provider-Neutral Deployment MCP Gateway

The Deployment MCP gateway provides a narrow, server-side-authorized release inspection, scoped Argo CD sync, safe Kargo promotion retry, bounded internal application check, and durable receipt path for Agents across **AGY (`agy-cli`)**, **Codex (`codex-app-server`)**, and generic **exec/AnyPi** runners.

## Architecture & Security Model

1. **Zero credentials in runner pods**:
   - Runners receive only a short-lived projected Kubernetes ServiceAccount token (`audience: agents.proompteng.ai/deployment-mcp`, mounted read-only at `/var/run/secrets/agents-deployment-mcp/token`, `expirationSeconds: 600`, `automountServiceAccountToken: false`).
   - GitHub API tokens, PostgreSQL credentials, and Argo/Kargo API permissions stay exclusively in the gateway process and are added to `AGENTS_CONTROLLER_BLOCKED_SECRETS` when bootstrap is enabled.
2. **Server-side authorization & immutable scope ceiling**:
   - Every deployment-scoped `AgentRun` requires a direct human owner-submitted immutable annotation `agents.proompteng.ai/deployment-scope` (bound into `specHash` and enforced immutable by `agents-provider-admission`).
   - Shared control-plane submissions (`agents-sa` / `POST /v1/agent-runs`) and service accounts (`system:serviceaccount:*`) are unconditionally denied from creating deployment-scoped `AgentRun`s.
   - Any attempt to grant or expand deployment authority via `spec.parameters` (`deployment_scope`, `allow_argo_sync`, `allow_kargo_retry`, `approved_by`, etc.) fails closed at admission, controller reconciliation, job launch, and gateway execution.
   - Gateway mutations fail closed unless **both** the gateway policy ceiling (`enableMutations: true`) and environment gate (`DEPLOYMENT_MCP_ENABLE_MUTATIONS=true`) are explicitly enabled.
   - Supports both live **Stage 0** (`scope_policy`) and **Stage 2 Ofz** (`ofz_and_scope_policy` with `LAUNCH_RECHECK` dry-run verification).
3. **Execution-time rechecks & release-boundary preservation**:
   - **Scoped reads** (`inspect_release_status`, `inspect_scoped_workload`, `inspect_kargo_stage`) reuse `services/agents/src/auto-ontology-mcp/fleet.ts`, enforce bounded Events and TOCTOU-checked redacted Pod logs, and never act as a generic Kubernetes API proxy.
   - **`sync_argo_application`** rechecks caller identity, scope, policy, GitHub `main` merge lineage, non-draft approved PR, green CI check-runs, non-superseded head SHA, fresh observation timestamp (`maxEvidenceAgeSeconds`), exact `diffDigest`, and absence of forbidden resource kinds (`Secret`, `Role`, `ClusterRole`, `RoleBinding`, `ClusterRoleBinding`, `CustomResourceDefinition`, `ValidatingAdmissionPolicy`, `ValidatingWebhookConfiguration`, `MutatingWebhookConfiguration`, `NetworkPolicy`). It triggers syncs via Kubernetes `PATCH .operation` with `prune: false`, preserving manual `spec.syncPolicy`.
   - **`retry_kargo_promotion`** rechecks the Stage's selected eligible Freight, verified `kargo/<stage>` revision, and prior failed Promotion, copies `Stage.spec.promotionTemplate.spec.steps` + `vars` verbatim, and reconciles lost acknowledgements idempotently by deterministic name and `idempotencyKey` without duplicating Promotions.
   - **`run_application_checks`** executes only static, server-defined internal checks (e.g., Saigak `/readyz`, `/v1/models`, 1024-dim `/v1/embeddings`, `/metrics`; Agents `/health`, `/ready`, MCP gateway health) with `redirect: 'error'`, timeouts, and response byte caps.
4. **Durable receipts & Job exit vs. delivery distinction**:
   - Every mutation and acceptance check is persisted in PostgreSQL (`deployment_mcp_receipts`) with `UNIQUE (agent_run_uid, operation, idempotency_key)` and secret redaction prior to storage.
   - Receipts explicitly separate 8 lifecycle stages: `implementation`, `merge`, `ci`, `freight`, `promotion`, `reconciliation`, `rollout`, and `runtimeAcceptance`.
   - `agent-run-reconciler` sets a separate `DeliveryVerified` condition on deployment-scoped runs upon Job completion: a clean Job exit `0` **without** a verified receipt sets `DeliveryVerified=False` (`DeliveryNotVerified`), never misreporting Job exit as production delivery.
   - Operators inspect receipts read-only via `GET /v1/agent-runs/<name-or-uid>/delivery-receipts?namespace=agents`.

## Isolated Acceptance Verification

Run the end-to-end isolated acceptance harness covering **Saigak #17223**, **Agents #17232**, and all negative proofs (stale evidence, forbidden Secret diff, failed CI, unmerged draft PR, cross-scope access, lost-ack adoption, and `spec.parameters` escalation) over the real stdio bridge and HTTP gateway:

```bash
bun --cwd=services/agents run scripts/verify-deployment-mcp-acceptance.ts
```

Run the PostgreSQL 18 integration tests and full unit/wiring suites:

```bash
AGENTS_STORE_TEST_DATABASE_URL="postgres://postgres@127.0.0.1:5432/postgres" \
  bun --cwd=services/agents run test -- src/deployment-mcp/ src/server/kysely-migrations.test.ts src/runner/codex-runner-image-layout.test.ts src/server/agents-controller/immutable-spec.test.ts
```

## Bootstrap Approval Request (Disabled by Default)

No new permissions, gateway deployment, or admission policy activation are enabled by default (`deploymentMcpGateway.enabled: false`). Enabling live production usage requires explicit owner review and approval of the separate disabled bootstrap proposal PR covering:

| Area | Proposed Minimum Change | Why Needed |
| --- | --- | --- |
| **Workload identity** | Dedicated `ServiceAccount` `agents-deployment-mcp-gateway` in `agents` | Isolates gateway RBAC from `agents-sa` and runner service accounts (`agy-ultra`). |
| **Cluster-scoped RBAC** | `ClusterRole` `agents-deployment-mcp-tokenreview`: `create` on `authentication.k8s.io/tokenreviews` | Verifies short-lived runner projected SA tokens on every MCP request. |
| **Argo CD RBAC (`argocd` ns)** | Namespace `Role`: `get`, `list`, `patch` on `argoproj.io/applications` (resourceNames allowlisted to approved apps, e.g. `saigak`, `agents`) | Reads sync/diff status and triggers manual-preserving `.operation` syncs (`prune: false`) only for allowlisted apps. |
| **Kargo RBAC (`agents-release` ns)** | Namespace `Role`: `get`, `list` on `kargo.akuity.io/stages`, `freights`, `promotions`; `create` on `promotions` | Inspects Stage/Freight state and creates template-preserving retry Promotions. |
| **Workload read RBAC (`saigak`, `agents` ns)** | Namespace `Role`: read-only `get`, `list` on `pods`, `pods/log`, `events`, `deployments`, `statefulsets`, `jobs` (zero `secrets` read) | Reuses fleet reads and bounded sanitized diagnostics without arbitrary API access. |
| **Runner identity read (`agents` ns)** | Namespace `Role`: `get` on `agentruns`, `agents`, `agentproviders`, `jobs`, `pods` | Verifies runner pod -> Job -> AgentRun lineage and owner-approved scope annotation. |
| **Secrets & isolation** | Dedicated gateway DB + read-only GitHub CI token secrets mounted only in gateway pod; both listed in `AGENTS_CONTROLLER_BLOCKED_SECRETS` | Prevents runner pods from ever reading or mounting gateway credentials. |
| **NetworkPolicy** | Ingress to gateway port `8080` ONLY from runner pods in `agents`; egress ONLY to Kubernetes API, PostgreSQL, GitHub REST API (443), and allowlisted internal check targets (`saigak` 11434/11436, `agents` 3000/8080) | Blocks lateral movement and arbitrary URL/host probing. |
| **Admission policy** | Activate `docs/agents/deployment-mcp-admission-proposal.yaml` (`ValidatingAdmissionPolicy`) or enable `agents-provider-admission` webhook | Enforces human-owner-only creation and immutability of `agents.proompteng.ai/deployment-scope` at Kubernetes API admission. |

### Rollback & Post-Approval Resume
- **Instant kill-switch**: set `DEPLOYMENT_MCP_ENABLE_MUTATIONS=false` (keeps read-only inspection online while failing all mutations closed) or set `deploymentMcpGateway.enabled: false` in `argocd/applications/agents/values.yaml` and reconcile via normal GitOps (`main` -> CI -> Kargo -> Argo CD).
- **Post-approval live acceptance**: once the owner approves and rolls out the bootstrap PR, first enable with `enableMutations: false` (read-only smoke on `saigak` and `agents`), verify `GET /v1/agent-runs/<id>/delivery-receipts`, then run a single owner-annotated read+check run before enabling `enableMutations: true` for a reviewed PR sync.
